// The `container` sandbox (design 05-sandbox.md, Container sandbox): the run folder is made on the host exactly as
// `noop` makes it (trusted inputs, clone, alternates, empty hooks, every repo operation inherited), and every
// `exec`, `copyIn` and `copyOut` runs inside one container per run folder, so G3 holds at the OS level: the
// container sees only its mounts. The engine CLI (docker, owner decision 1) is called from this file only.
//
// Mounts, and nothing else from the host: the run folder read-write; each `toolchain.caches` folder read-only; the
// factory repo's `.git/objects` read-only at its host path (the clone's alternates file names it); and the run's own
// home and Claude config folders, made fresh per run beside the run folders and mounted at the paths the runner
// names (its `homesDir` and `claudeConfigDir`, under the state folder, which is never mounted), plus a read-only
// relay folder beside them holding hard links to the gate hook and tool bridge sockets (relay). The run-deps cache
// (src/shared/install-cache.ts) is never mounted either: its steps (clone the entry in, touch it, store a new one)
// name a path under `<state>/run-deps` and run on the host in the run folder, which is the same path inside the
// container, so node_modules comes from the lock file's entry, never from the host checkout. Create refuses a mount
// that is, holds or lies inside a `deny_paths` entry, the secrets folder or the state folder, a mount that is or
// holds the owner's home, and a mount inside the home other than the run folder, the repo's objects, a toolchain
// cache or the container's own folders, all compared as real paths (mountRefusal). A missing engine stops create;
// nothing falls back to `noop`.

import { cp, link, lstat, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sha256Hex } from "../../shared/hash.js";
import type { ExecOptions, ExecResult, FolderEnd, SandboxHandle, SandboxSpec } from "../../shared/sandbox.js";
import { errorText, type Logger } from "../../shared/log.js";
import { isUnder, normalize } from "../../shared/tools/paths.js";
import { GATE_HOOKS_DIR, HOOK_SPEC } from "../../plugin-api.js";
import { NoOpSandbox, type ProcessRunner } from "./noop-sandbox.js";
import { deniedHosts, networkFlags, networkSetup, networkTeardown, proxyName, runIdOf } from "./container-network.js";

/** The engine's CLI (owner decision 1, 2026-12-05). */
export const ENGINE = "docker";
/** The image every run container starts from; built from `src/impl/sandbox/container/Dockerfile`. */
export const DEFAULT_IMAGE = "software-factory-sandbox:latest";
/** The label on everything this plugin creates; containers carry `=<hash of worktrees_dir>`, so prune never touches another factory's. */
export const LABEL = "software-factory.sandbox";
/** How often `create` runs a prune pass, at most (owner decision 2b: resource GC on a schedule). */
export const PRUNE_EVERY_MS = 60 * 60 * 1000;
/** The folder under the worktrees dir holding each run container's own home and Claude config, beside the run folders. */
export const CONTAINER_DIR = ".container";
/** The folder under a container's own folder holding the runner's relayed sockets and bridge script, mounted read-only. */
export const RELAY_DIR = "relay";
/** Where the relay folder is mounted in the container: short, so a socket path stays under the 108-byte limit. */
export const RELAY_TARGET = "/run/sf-relay";
/** The run-deps folder name under the state dir (src/compose.ts, runDepsDir). */
const RUN_DEPS = "run-deps";
/** The most disk the plugin's labelled images may use together (owner decision 2b: a cap with no setting). */
export const IMAGE_DISK_CAP_BYTES = 20 * 1024 ** 3;
/** Environment names the engine CLI itself reads: passed with their value, never as the client's own. */
const CLIENT_KEYS: ReadonlySet<string> = new Set(["HOME", "TMPDIR"]);

/** The engine is not installed or its daemon is not running: the run stops at create (no fallback to `noop`). */
export class ContainerEngineMissing extends Error {
  constructor(detail: string) {
    super(`plugins.sandbox selects "container", but the ${ENGINE} engine is not available (${detail}). Start it, or set "plugins": { "sandbox": "noop" } (docs/plugins/sandbox.md)`);
  }
}

/** One bind mount: `host` is the source on the host, `target` the path inside the container. */
export interface Mount { readonly host: string; readonly target: string; readonly readonly: boolean }

export interface ContainerOptions {
  readonly image?: string;
  /** `toolchain.caches`: mounted read-only. */
  readonly caches: readonly string[];
  /** `deny_paths`: never mounted, never overlapped. */
  readonly deny_paths: readonly string[];
  readonly secrets_dir: string;
  readonly state_dir: string;
  /** The owner's home: never mounted, nor any folder holding it. */
  readonly home: string;
  /** The runner's per-run homes and Claude config dir (claudeDirs): container paths backed by fresh host folders. */
  readonly homes_dir: string;
  readonly claude_config_dir: string;
  readonly local?: boolean;
  readonly clock: { now(): Date };
  readonly log?: Logger;
  /** The host user the container runs as, so files it writes in the run folder are the owner's. Absent: the image's user. */
  readonly user?: string;
  /** The hosts the container may reach, as `host:port` (containerAllowlist: the network probe's targets). Empty or absent: no network. */
  readonly allow?: readonly string[];
}

/** The engine client's own environment: the worker's LANG, PATH, HOME and TMPDIR, nothing else (as `noop` runs git). */
function clientEnv(): Record<string, string> {
  const env: Record<string, string> = { LANG: process.env.LANG ?? "C.UTF-8" };
  for (const key of ["PATH", "HOME", "TMPDIR"]) {
    const v = process.env[key];
    if (v) env[key] = v;
  }
  return env;
}

const overlaps = (a: string, b: string): boolean => isUnder(a, b) || isUnder(b, a);

/** `p` with every symlink resolved: the real path of its deepest existing folder, then the rest as written. */
async function realPath(p: string): Promise<string> {
  const rest: string[] = [];
  let at = normalize(p);
  for (;;) {
    const real = await realpath(at).catch(() => null);
    if (real !== null) return normalize(join(real, ...rest));
    const up = dirname(at);
    if (up === at) return normalize(p);
    rest.unshift(basename(at));
    at = up;
  }
}

/** What `mountRefusal` checks against: the loaded config's paths and the worktrees dir holding the container's own folders. */
export type MountRules = Pick<ContainerOptions, "deny_paths" | "secrets_dir" | "state_dir" | "home" | "caches"> & { readonly worktrees_dir: string };

/**
 * Why `mounts` may not be used, or null (coordinator decision on wi_29af7bc5, 2026-12-15). Every path is compared as
 * a real path, so a symlink hides nothing. A mount may not be, hold or lie inside a denied path, the secrets folder
 * or the state folder, nor be or hold the owner's home. Inside the home only these may be mounted: `inHome` (the run
 * folder and the repo's objects), a configured `toolchain.caches` folder and the container's own folders under
 * `<worktrees_dir>/.container`. A comma would break the engine's `--mount` syntax, so it is refused too.
 */
export async function mountRefusal(mounts: readonly Mount[], rules: MountRules, inHome: readonly string[] = []): Promise<string | null> {
  const denied = await Promise.all([...rules.deny_paths, rules.secrets_dir].map(async (d) => ({ d, real: await realPath(d) })));
  const state = await realPath(rules.state_dir);
  const home = await realPath(rules.home);
  const allowed = new Set(await Promise.all([...inHome, ...rules.caches].map(realPath)));
  const own = await realPath(join(rules.worktrees_dir, CONTAINER_DIR));
  for (const m of mounts) {
    if (!isAbsolute(m.host) || m.host.includes(",") || m.target.includes(",")) return `container mount ${m.host}: not an absolute path without commas`;
    const host = await realPath(m.host);
    for (const { d, real } of denied) if (overlaps(host, real)) return `container mount ${m.host} overlaps the denied path ${d}`;
    if (overlaps(host, state)) return `container mount ${m.host} overlaps the state folder ${rules.state_dir}`;
    if (isUnder(home, host)) return `container mount ${m.host} is or holds the owner's home ${rules.home}`;
    if (isUnder(host, home) && !allowed.has(host) && !(isUnder(host, own) && host !== own)) {
      return `container mount ${m.host} lies inside the owner's home ${rules.home} and is not the run folder, the repo's objects, a toolchain cache or the container's own folder`;
    }
  }
  return null;
}

/** Claude Code's folder name under `<config>/projects` for a working folder: every character but [a-zA-Z0-9] as `-`. */
const projectKey = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/** The engine argv that starts run folder `id`'s container: long-lived, labelled, every mount explicit. */
export function runArgv(name: string, label: string, image: string, mounts: readonly Mount[], network: readonly string[], user?: string): string[] {
  return [
    ENGINE, "run", "--detach", "--rm", "--init", "--name", name, "--label", label,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--tmpfs", "/tmp",
    ...(user ? ["--user", user] : []),
    ...network,
    ...mounts.flatMap((m) => ["--mount", `type=bind,source=${m.host},target=${m.target}${m.readonly ? ",readonly" : ""}`]),
    image, "sleep", "infinity",
  ];
}

/**
 * The engine argv that runs `cmd` in container `name`, and the engine client's environment. Every variable reaches
 * the container by name (`-e NAME`), its value only in the client's environment, never on the command line; HOME
 * and TMPDIR, which the client reads itself, go as `-e NAME=value` (paths). PATH is the image's. An absolute
 * command (the runner's host `claude` path) runs by its name from the image's PATH. Claude Code's own OS sandbox is
 * off inside the container (owner decision 3: the container is the one boundary).
 */
export function execArgv(name: string, cwd: string, cmd: readonly string[], env: Readonly<Record<string, string>>, stdin: boolean): { argv: string[]; env: Record<string, string> } {
  const client = clientEnv();
  const flags: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (k === "PATH") continue;
    if (CLIENT_KEYS.has(k)) flags.push("-e", `${k}=${v}`);
    else { flags.push("-e", k); client[k] = v; }
  }
  const [bin = "", ...rest] = cmd;
  const inner = [isAbsolute(bin) ? basename(bin) : bin, ...rest.map((a, i) => (rest[i - 1] === "--settings" ? innerSandboxOff(a) : a))];
  return { argv: [ENGINE, "exec", ...(stdin ? ["-i"] : []), "-w", cwd, ...flags, name, ...inner], env: client };
}

/** A `--settings` JSON with `sandbox.enabled` set to false; any other text unchanged. */
export function innerSandboxOff(settings: string): string {
  try {
    const s = JSON.parse(settings) as Record<string, unknown>;
    const box = s.sandbox;
    if (typeof box !== "object" || box === null) return settings;
    return JSON.stringify({ ...s, sandbox: { ...box, enabled: false } });
  } catch {
    return settings;
  }
}

/** Run folders in their own container each: `noop`'s clone on the host, with every command run inside the container. */
export class ContainerSandbox extends NoOpSandbox {
  private readonly image: string;
  private readonly label: string;
  private lastPrune = Number.NEGATIVE_INFINITY;
  /** The ID of the image in use, from the last `ready` check: never removed by the disk cap. */
  private imageId = "";
  private readonly engine: ProcessRunner;

  /** `engine` runs the engine CLI on the host; absent, it runs as `noop` runs a command (`git` likewise). */
  constructor(worktreesDir: string, private readonly o: ContainerOptions, engine?: ProcessRunner, git?: ProcessRunner) {
    super(worktreesDir, git, undefined, { local: o.local === true });
    this.engine = engine ?? ((cmd, { cwd, ...rest }) => super.exec({ id: "", workdir: cwd }, cmd, rest));
    this.image = o.image ?? DEFAULT_IMAGE;
    this.label = `${LABEL}=${sha256Hex(resolve(worktreesDir), 12)}`;
  }

  override async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const started = this.o.clock.now().getTime();
    await this.ready();
    await this.cacheMounts();
    await this.pruneIfDue();
    const handle = await super.create(spec);
    try {
      await this.start(handle);
    } catch (err) {
      await this.destroy(handle);
      throw err;
    }
    this.o.log?.info("container sandbox: started", { sandbox_id: handle.id, overhead_ms: this.o.clock.now().getTime() - started });
    return handle;
  }

  /**
   * A paused run's folder (design §5 Pause): `noop`'s check, then its container, started again when it is gone (a
   * daemon or host restart removes a `--rm` container). Null when it cannot be started: the run gets a new folder,
   * whose create reports why.
   */
  override async reattach(id: string): Promise<SandboxHandle | null> {
    const handle = await super.reattach(id);
    if (!handle) return null;
    const env = clientEnv();
    const state = await this.engine([ENGINE, "container", "inspect", "--format", "{{.State.Running}}", containerName(id)], { cwd: this.worktreesDir, env }).catch(() => null);
    if (state?.exit_code === 0 && state.stdout.trim() === "true") return handle;
    try {
      await this.ready();
      await this.engine([ENGINE, "rm", "--force", containerName(id)], { cwd: this.worktreesDir, env });
      await this.start(handle);
      return handle;
    } catch (err) {
      this.o.log?.warn("container sandbox: reattach could not start the container", { sandbox_id: id, error: errorText(err) });
      return null;
    }
  }

  override async exec(handle: SandboxHandle, cmd: readonly string[], opts: ExecOptions): Promise<ExecResult> {
    if (this.cacheStep(cmd)) return super.exec(handle, cmd, opts);
    const cwd = opts.cwd ? join(handle.workdir, opts.cwd) : handle.workdir;
    const run = await this.syncRunHome(handle, opts.env, cwd);
    const inner = run ? await this.relay(handle, cmd, opts.env.HOME!) : cmd;
    const { argv, env } = execArgv(containerName(handle.id), cwd, inner, opts.env, opts.stdin !== undefined);
    try {
      return await this.engine(argv, {
        cwd: this.worktreesDir,
        env,
        ...(opts.stdin !== undefined && { stdin: opts.stdin }),
        ...(opts.timeout_ms !== undefined && { timeout_ms: opts.timeout_ms }),
        ...(opts.signal !== undefined && { signal: opts.signal }),
        ...(opts.onStdout !== undefined && { onStdout: opts.onStdout }),
      });
    } finally {
      if (run) await this.syncSessionsBack(handle, cwd).catch((err: unknown) => this.o.log?.warn("container sandbox: copying the Claude sessions back failed", { sandbox_id: handle.id, error: errorText(err) }));
    }
  }

  override async copyIn(handle: SandboxHandle, hostPath: string, sandboxPath: string): Promise<void> {
    await this.engineOk([ENGINE, "cp", "--", hostPath, `${containerName(handle.id)}:${join(handle.workdir, sandboxPath)}`]);
  }

  override async copyOut(handle: SandboxHandle, sandboxPath: string, hostPath: string): Promise<void> {
    await this.engineOk([ENGINE, "cp", "--", `${containerName(handle.id)}:${join(handle.workdir, sandboxPath)}`, hostPath]);
  }

  /** Removes the run's container (owner decision 2b), its own home folder, then the run folder as `noop` does. Idempotent. */
  override async destroy(handle: SandboxHandle, end?: FolderEnd): Promise<void> {
    await this.engine([ENGINE, "rm", "--force", containerName(handle.id)], { cwd: this.worktreesDir, env: clientEnv() }).catch(() => null);
    if ((this.o.allow ?? []).length > 0) await this.removeNetwork(handle.id, true);
    await rm(join(this.worktreesDir, CONTAINER_DIR, handle.id), { recursive: true, force: true });
    await super.destroy(handle, end);
  }

  /**
   * One GC pass (owner decision 2b): removes this factory's run containers whose run folder is gone (a process that
   * died before `destroy`), then the dangling images, volumes and networks carrying the plugin's label.
   */
  async prune(): Promise<void> {
    const env = clientEnv();
    const listed = await this.engine([ENGINE, "ps", "--all", "--filter", `label=${this.label}`, "--format", "{{.Names}}"], { cwd: this.worktreesDir, env });
    for (const name of listed.exit_code === 0 ? listed.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : []) {
      const id = runIdOf(name);
      if (!(await stat(join(this.worktreesDir, id)).catch(() => null))) await this.engine([ENGINE, "rm", "--force", name], { cwd: this.worktreesDir, env });
    }
    for (const what of ["image", "volume", "network"]) await this.engine([ENGINE, what, "prune", "--force", "--filter", `label=${LABEL}`], { cwd: this.worktreesDir, env });
    await this.capImages();
  }

  /**
   * Keeps the labelled images under IMAGE_DISK_CAP_BYTES (owner decision 2b): the image in use counts first and is
   * always kept, then the others newest first; each one that would pass the cap is removed. An image a container
   * still uses fails to remove and stays.
   */
  private async capImages(): Promise<void> {
    const env = clientEnv();
    const listed = await this.engine([ENGINE, "image", "ls", "--no-trunc", "--quiet", "--filter", `label=${LABEL}`], { cwd: this.worktreesDir, env });
    const ids = [...new Set(listed.exit_code === 0 ? listed.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [])];
    if (ids.length === 0) return;
    const sized = await this.engine([ENGINE, "image", "inspect", "--format", "{{.Size}}", ...ids], { cwd: this.worktreesDir, env });
    if (sized.exit_code !== 0) return;
    const sizes = sized.stdout.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isFinite(n));
    if (sizes.length !== ids.length) return;
    const order = ids.map((id, i) => ({ id, size: sizes[i]! })).sort((a, b) => Number(b.id === this.imageId) - Number(a.id === this.imageId));
    let used = 0;
    for (const { id, size } of order) {
      if (id === this.imageId || used + size <= IMAGE_DISK_CAP_BYTES) used += size;
      else await this.engine([ENGINE, "image", "rm", id], { cwd: this.worktreesDir, env });
    }
  }

  /**
   * Removes run folder `id`'s egress proxy and internal network; each step may fail when it is already gone. With
   * `report`, first logs the hosts the proxy refused, so a run that tried another host shows it in the run log.
   */
  private async removeNetwork(id: string, report = false): Promise<void> {
    const env = clientEnv();
    if (report) {
      const logs = await this.engine([ENGINE, "container", "logs", proxyName(id)], { cwd: this.worktreesDir, env }).catch(() => null);
      const denied = logs?.exit_code === 0 ? deniedHosts(logs.stdout) : [];
      if (denied.length > 0) this.o.log?.warn("container sandbox: the egress proxy refused hosts not on the allowlist", { sandbox_id: id, hosts: denied.join(", ") });
    }
    for (const step of networkTeardown(id)) await this.engine([ENGINE, ...step], { cwd: this.worktreesDir, env }).catch(() => null);
  }

  private async pruneIfDue(): Promise<void> {
    const now = this.o.clock.now().getTime();
    if (now - this.lastPrune < PRUNE_EVERY_MS) return;
    this.lastPrune = now;
    await this.prune().catch((err: unknown) => this.o.log?.warn("container sandbox: prune failed", { error: errorText(err) }));
  }

  /** Throws ContainerEngineMissing when the engine CLI or its daemon is not there, and a build hint when the image is missing. */
  private async ready(): Promise<void> {
    const env = clientEnv();
    const version = await this.engine([ENGINE, "version", "--format", "{{.Server.Version}}"], { cwd: this.worktreesDir, env })
      .catch((err: unknown) => { throw new ContainerEngineMissing(err instanceof Error ? err.message.slice(0, 200) : "could not run"); });
    if (version.exit_code !== 0) throw new ContainerEngineMissing(version.stderr.trim().slice(0, 200) || `exit ${version.exit_code}`);
    const image = await this.engine([ENGINE, "image", "inspect", "--format", "{{.Id}}", this.image], { cwd: this.worktreesDir, env });
    if (image.exit_code !== 0) throw new Error(`the container image ${this.image} is missing: build it with \`${ENGINE} build -t ${this.image} src/impl/sandbox/container\` (docs/plugins/sandbox.md)`);
    this.imageId = image.stdout.trim();
  }

  private async engineOk(argv: string[]): Promise<void> {
    const r = await this.engine(argv, { cwd: this.worktreesDir, env: clientEnv() });
    if (r.exit_code !== 0) throw new Error(`${argv.slice(0, 2).join(" ")} failed: ${r.stderr.trim().slice(0, 300)}`);
  }

  /** The factory repo's objects folder the clone borrows from: the alternates file `noop` wrote before any agent ran. */
  private async objectsOf(workdir: string): Promise<string> {
    const text = await readFile(join(workdir, ".git", "objects", "info", "alternates"), "utf8");
    const first = text.split("\n").map((l) => l.trim()).find(Boolean);
    if (!first || !isAbsolute(first)) throw new Error("container sandbox: the run folder has no absolute alternates path");
    return first;
  }

  private get rules(): MountRules {
    return { ...this.o, worktrees_dir: this.worktreesDir };
  }

  /** The `toolchain.caches` mounts, read-only at their host paths; throws when one may not be mounted. */
  private async cacheMounts(): Promise<Mount[]> {
    const caches = this.o.caches.map((c) => ({ host: c, target: c, readonly: true }));
    const refused = await mountRefusal(caches, this.rules);
    if (refused) throw new Error(refused);
    return caches;
  }

  /** Makes the run folder's own home and Claude config folders and starts its container with every mount explicit. */
  private async start(handle: SandboxHandle): Promise<void> {
    const caches = await this.cacheMounts();
    const own = join(this.worktreesDir, CONTAINER_DIR, handle.id);
    const homes = join(own, "homes");
    const config = join(own, "claude-config");
    await mkdir(homes, { recursive: true });
    await mkdir(config, { recursive: true });
    const relay = join(own, RELAY_DIR);
    await mkdir(relay, { recursive: true, mode: 0o700 });
    const objects = await this.objectsOf(handle.workdir);
    const mounts: Mount[] = [
      { host: handle.workdir, target: handle.workdir, readonly: false },
      ...caches,
      { host: objects, target: objects, readonly: true },
      { host: homes, target: this.o.homes_dir, readonly: false },
      { host: config, target: this.o.claude_config_dir, readonly: false },
      { host: relay, target: RELAY_TARGET, readonly: true },
    ];
    const why = await mountRefusal(mounts, this.rules, [handle.workdir, objects]);
    if (why) throw new Error(why);
    const allow = this.o.allow ?? [];
    if (allow.length > 0) await this.removeNetwork(handle.id); // a reattach's leftovers
    for (const step of networkSetup(handle.id, this.label, this.image, allow, this.o.user)) await this.engineOk([ENGINE, ...step]);
    const r = await this.engine(runArgv(containerName(handle.id), this.label, this.image, mounts, networkFlags(handle.id, allow), this.o.user), { cwd: this.worktreesDir, env: clientEnv() });
    if (r.exit_code !== 0) throw new Error(`${ENGINE} run failed: ${r.stderr.trim().slice(0, 300)}`);
  }

  /**
   * A run-deps cache step (install-cache.ts: clone an entry in, touch it, store a new one): `cp` or `touch` naming a
   * path under `<state>/run-deps`, every other path relative to the run folder. It runs on the host, so the cache is
   * filled and read without the container mounting it.
   */
  private cacheStep(cmd: readonly string[]): boolean {
    const [bin, ...args] = cmd;
    if (bin !== "cp" && bin !== "touch") return false;
    const root = normalize(join(this.o.state_dir, RUN_DEPS));
    const paths = args.filter((a) => !a.startsWith("-"));
    const inCache = (p: string) => isAbsolute(p) && isUnder(normalize(p), root) && !p.split("/").includes("..");
    return paths.some(inCache) && paths.every((p) => inCache(p) || (!isAbsolute(p) && !p.split("/").includes("..")));
  }

  /**
   * Before a command whose HOME is a runner's run home (`<homes_dir>/<run id>`): copies that home, the run's gate
   * hook folder and the stored Claude sessions for `cwd` (`projects/<key>`, so a paused run resumes) into the
   * container's own folders, regular files and folders only (no link or socket is followed). True for such a command.
   */
  private async syncRunHome(handle: SandboxHandle, env: Readonly<Record<string, string>>, cwd: string): Promise<boolean> {
    const home = env.HOME;
    if (!home || !isAbsolute(home)) return false;
    const root = normalize(this.o.homes_dir);
    if (!isUnder(normalize(home), root) || normalize(home) === root) return false;
    const run = relative(this.o.homes_dir, home);
    const own = join(this.worktreesDir, CONTAINER_DIR, handle.id);
    await copyPlain(home, join(own, "homes", run));
    await copyPlain(join(this.o.claude_config_dir, GATE_HOOKS_DIR, run), join(own, "claude-config", GATE_HOOKS_DIR, run));
    await copyPlain(join(this.o.claude_config_dir, "projects", projectKey(cwd)), join(own, "claude-config", "projects", projectKey(cwd)));
    return true;
  }

  /**
   * Makes the runner's host sockets reachable in the container (reviewer finding on wi_29af7bc5): the gate hook host
   * and the tool bridge listen under the worker's temp folder, which the container never mounts, and an unreachable
   * hook socket lets the action through. Each socket the run's hook spec or its `--mcp-config` names is hard-linked
   * into `<own>/relay`, mounted read-only at RELAY_TARGET; a file the bridge runs from outside the mounts (its
   * script) is copied there; the host node binary becomes the image's `node`. The copied hook spec names the relayed
   * socket and fails closed, and every relayed socket is probed from inside the container first: one that cannot be
   * reached stops the command with an error, never a hook that quietly allows. Returns `cmd` with those paths mapped.
   */
  private async relay(handle: SandboxHandle, cmd: readonly string[], home: string): Promise<string[]> {
    const dir = join(this.worktreesDir, CONTAINER_DIR, handle.id, RELAY_DIR);
    const map = new Map<string, string>([[process.execPath, "node"]]);
    const sockets: string[] = [];
    const reach = async (p: string): Promise<string | null> => {
      if (map.has(p)) return map.get(p)!;
      const s = await lstat(p).catch(() => null);
      if (!s || (!s.isSocket() && !(s.isFile() && !isUnder(normalize(p), normalize(handle.workdir))))) return null;
      const name = `${sha256Hex(p, 12)}${s.isSocket() ? ".sock" : `-${basename(p)}`}`;
      const to = join(dir, name);
      await rm(to, { force: true });
      if (s.isSocket()) {
        await link(p, to).catch((err: unknown) => { throw new Error(`container sandbox: the runner's socket ${p} cannot be reached in the container: ${errorText(err)}`); });
        sockets.push(join(RELAY_TARGET, name));
      } else await cp(p, to);
      map.set(p, join(RELAY_TARGET, name));
      return join(RELAY_TARGET, name);
    };
    const specPath = join(this.worktreesDir, CONTAINER_DIR, handle.id, "claude-config", GATE_HOOKS_DIR, relative(this.o.homes_dir, home), HOOK_SPEC);
    const spec = await readFile(specPath, "utf8").then((t) => JSON.parse(t) as Record<string, unknown>).catch(() => null);
    if (spec && typeof spec.socket === "string") {
      const socket = await reach(spec.socket);
      if (!socket) throw new Error(`container sandbox: the gate hook socket ${spec.socket} is not there`);
      await writeFile(specPath, `${JSON.stringify({ ...spec, socket, fail_closed: true }, null, 2)}\n`, { mode: 0o600 });
    }
    const at = cmd.indexOf("--mcp-config");
    const servers = at >= 0 ? mcpArgs(cmd[at + 1] ?? "") : [];
    for (const a of servers) if (isAbsolute(a)) await reach(a);
    for (const s of sockets) {
      const probe = await this.engine([ENGINE, "exec", containerName(handle.id), "node", "-e", PROBE, s], { cwd: this.worktreesDir, env: clientEnv(), timeout_ms: PROBE_TIMEOUT_MS });
      if (probe.exit_code !== 0) throw new Error(`container sandbox: the runner's socket ${s} cannot be reached in the container, so its gate checks would not run (on Docker Desktop, host unix sockets do not pass into the VM): set "plugins": { "sandbox": "noop" }`);
    }
    return cmd.map((a) => [...map].reduce((s, [from, to]) => s.split(from).join(to), a));
  }

  /** After such a command: its Claude sessions back to the host's `projects/<key>`, where the runner looks for them (hasSession). */
  private async syncSessionsBack(handle: SandboxHandle, cwd: string): Promise<void> {
    const key = projectKey(cwd);
    await copyPlain(join(this.worktreesDir, CONTAINER_DIR, handle.id, "claude-config", "projects", key), join(this.o.claude_config_dir, "projects", key));
  }
}

/** Every server's `args` in an `--mcp-config` JSON (the tool bridge's script and socket); none for other text. */
function mcpArgs(config: string): string[] {
  try {
    const servers = (JSON.parse(config) as { mcpServers?: Record<string, { args?: unknown }> }).mcpServers ?? {};
    return Object.values(servers).flatMap((s) => (Array.isArray(s.args) ? s.args.filter((a): a is string => typeof a === "string") : []));
  } catch {
    return [];
  }
}

/** Run inside the container as `node -e PROBE <socket>`: exits 0 once the socket accepts a connection, 1 otherwise. */
const PROBE = "const s=require('node:net').connect(process.argv[1]);s.on('connect',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1))";
/** The longest a socket probe may take; a probe past it fails. */
const PROBE_TIMEOUT_MS = 10_000;

/** The container's name for run folder `id`. */
export const containerName = (id: string): string => `sf-${id}`;

async function copyPlain(from: string, to: string): Promise<void> {
  if (!(await stat(from).catch(() => null))?.isDirectory()) return;
  await cp(from, to, {
    recursive: true,
    force: true,
    filter: async (src) => {
      const s = await lstat(src).catch(() => null);
      return s !== null && (s.isDirectory() || s.isFile());
    },
  });
}
