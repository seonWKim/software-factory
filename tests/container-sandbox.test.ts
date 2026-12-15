import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { GATE_HOOKS_DIR, HOOK_SPEC } from "../src/plugin-api.js";
import { REGISTRY } from "../src/plugins.js";
import type { ExecResult } from "../src/shared/sandbox.js";
import type { ProcessRunner } from "../src/impl/sandbox/noop-sandbox.js";
import { cacheKey, cachedInstall } from "../src/worker/install-cache.js";
import {
  CONTAINER_DIR, ContainerEngineMissing, ContainerSandbox, type ContainerOptions, IMAGE_DISK_CAP_BYTES, LABEL, type Mount, PRUNE_EVERY_MS, RELAY_DIR, RELAY_TARGET, execArgv, innerSandboxOff, mountRefusal,
} from "../src/impl/sandbox/container-sandbox.js";
import { canListen } from "./helpers/gate-hooks-fixture.js";
import { tempDir } from "./helpers/temp-dir.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
const ok = (stdout = ""): ExecResult => ({ exit_code: 0, signal: null, stdout, stderr: "", timed_out: false });
const fail = (stderr: string): ExecResult => ({ exit_code: 1, signal: null, stdout: "", stderr, timed_out: false });
const WARM = ["npm", "run", "warm"];

/** A factory repo with a committed lock file and its own node_modules, plus the folders a loaded config names. */
function world() {
  const root = tempDir("sf-ctr-", { real: true });
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  const lock = '{"lockfileVersion":3}\n';
  writeFileSync(join(repo, "package-lock.json"), lock);
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "init");
  mkdirSync(join(repo, "node_modules", "x"), { recursive: true }); // the host checkout's own: never mounted
  const state = join(root, "state");
  for (const name of [cacheKey(lock), cacheKey(lock, WARM), cacheKey("other lock")]) mkdirSync(join(state, "run-deps", name, "node_modules"), { recursive: true });
  const o: ContainerOptions = {
    caches: [join(root, "caches", "npm"), join(root, "caches", "cargo")],
    deny_paths: [join(root, "home", ".ssh"), join(state, "db")],
    secrets_dir: join(root, "secrets"),
    state_dir: state,
    home: join(root, "home"),
    homes_dir: join(state, "agents", "homes"),
    claude_config_dir: join(state, "agents", "claude-config"),
    local: true,
    clock: { now: () => new Date(Date.UTC(2026, 11, 12)) },
  };
  return { root, repo, state, lock, o, worktrees: join(root, "worktrees") };
}

/** A fake engine: answers every engine call and records its argv; `over` answers chosen subcommands. */
function engine(over: Partial<Record<string, (argv: readonly string[]) => Promise<ExecResult>>> = {}) {
  const calls: (readonly string[])[] = [];
  const envs: Record<string, string>[] = [];
  const run: ProcessRunner = async (argv, opts) => {
    calls.push(argv);
    envs.push({ ...opts.env });
    const answer = over[argv[1]!];
    return answer ? answer(argv) : ok();
  };
  return { run, calls, envs, sub: (name: string) => calls.filter((c) => c[1] === name) };
}

const mountsOf = (argv: readonly string[]): Mount[] =>
  argv.flatMap((a, i) => (argv[i - 1] === "--mount" ? [a] : [])).map((spec) => {
    const kv = Object.fromEntries(spec.split(",").map((p) => p.split("=") as [string, string]));
    return { host: kv.source!, target: kv.target!, readonly: spec.split(",").includes("readonly") };
  });

describe("ContainerSandbox", { timeout: 30_000 }, () => {
  it("mounts the run folder read-write, each cache and the repo's .git/objects read-only at their host paths, and nothing else from the host", async () => {
    const w = world();
    const e = engine();
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: "factory/wi_1", base_ref: "main" });
    const [run] = e.sub("run");
    expect(run).toBeDefined();
    const mounts = mountsOf(run!);
    const objects = join(w.repo, ".git", "objects");
    const own = join(w.worktrees, CONTAINER_DIR, h.id);
    expect(mounts).toEqual([
      { host: h.workdir, target: h.workdir, readonly: false },
      { host: w.o.caches[0], target: w.o.caches[0], readonly: true },
      { host: w.o.caches[1], target: w.o.caches[1], readonly: true },
      { host: objects, target: objects, readonly: true },
      { host: join(own, "homes"), target: w.o.homes_dir, readonly: false },
      { host: join(own, "claude-config"), target: w.o.claude_config_dir, readonly: false },
      { host: join(own, RELAY_DIR), target: RELAY_TARGET, readonly: true },
    ]);
    expect(readFileSync(join(h.workdir, ".git", "objects", "info", "alternates"), "utf8").trim()).toBe(objects);
    expect(run![run!.indexOf("--label") + 1]).toMatch(new RegExp(`^${LABEL.replace(/\./g, "\\.")}=[0-9a-f]{12}$`));
    expect(run!.slice(-3)).toEqual(["software-factory-sandbox:latest", "sleep", "infinity"]);
  });

  it("never mounts the secrets folder, the state folder, the owner's home or a deny_paths entry", async () => {
    const w = world();
    const e = engine();
    const h = await new ContainerSandbox(w.worktrees, w.o, e.run).create({ repo: w.repo, branch: null, base_ref: "main" });
    const hosts = mountsOf(e.sub("run")[0]!).map((m) => m.host);
    const under = (p: string, d: string) => !relative(d, p).startsWith("..");
    for (const host of hosts) {
      expect(under(host, w.o.secrets_dir) || under(w.o.secrets_dir, host)).toBe(false);
      expect(under(host, w.state) || under(w.state, host)).toBe(false);
      expect(under(host, w.o.home) || under(w.o.home, host)).toBe(false);
      for (const d of w.o.deny_paths) expect(under(host, d) || under(d, host)).toBe(false);
    }
    expect(h.workdir.startsWith(w.worktrees)).toBe(true);
  });

  it("refuses at create a config whose mounts overlap a denied path, the secrets or state folder, or the owner's home", async () => {
    const w = world();
    const cases: [string, RegExp][] = [
      [join(w.o.home, ".ssh", "keys"), /denied path/],
      [w.o.secrets_dir, /denied path/],
      [join(w.state, "cache"), /state folder/],
      [join(w.state, "run-deps"), /state folder/],
      [w.root, /denied path|state folder|owner's home/],
      [w.o.home, /denied path|owner's home/],
    ];
    for (const [cache, why] of cases) {
      const e = engine();
      const sbx = new ContainerSandbox(w.worktrees, { ...w.o, caches: [cache] }, e.run);
      await expect(sbx.create({ repo: w.repo, branch: null, base_ref: "main" })).rejects.toThrow(why);
      expect(e.sub("run")).toEqual([]);
    }
    expect(existsSync(w.worktrees) ? readdirSync(w.worktrees).filter((n) => n.startsWith("sbx_")) : []).toEqual([]);
    const rules = { ...w.o, worktrees_dir: w.worktrees };
    expect(await mountRefusal([{ host: "relative/path", target: "/x", readonly: true }], rules)).toMatch(/absolute/);
    expect(await mountRefusal([{ host: "/a,b", target: "/x", readonly: true }], rules)).toMatch(/commas/);
  });

  it("inside the home mounts only the run folder, the repo's objects, the caches and its own folders, and never one touching the secrets, the state or a denied path, by real path", async () => {
    // The layout this repo runs in: worktrees, the repo, the secrets folder and the state folder all inside the home.
    const root = tempDir("sf-ctr-home-", { real: true });
    const home = join(root, "home");
    const repo = join(home, "Desktop", "repo");
    const state = join(repo, ".factory");
    const worktrees = join(home, ".worktrees", "runs");
    const run = join(worktrees, "sbx_1");
    const objects = join(repo, ".git", "objects");
    const cache = join(home, ".npm");
    for (const d of [run, objects, cache, state, join(home, ".config", "sf"), join(home, ".ssh"), join(home, "Documents")]) mkdirSync(d, { recursive: true });
    const rules = {
      home, state_dir: state, secrets_dir: join(home, ".config", "sf"), deny_paths: [join(home, ".ssh")], caches: [cache], worktrees_dir: worktrees,
    };
    const check = (host: string) => mountRefusal([{ host, target: host, readonly: true }], rules, [run, objects]);
    // Allowed inside the home: the run folder, the repo's objects, a configured cache, the container's own folders.
    for (const host of [run, objects, cache, join(worktrees, CONTAINER_DIR, "sbx_1", "homes")]) expect(await check(host)).toBeNull();
    // Anything else inside the home is refused, and so is the container folder root itself.
    expect(await check(join(home, "Documents"))).toMatch(/lies inside the owner's home/);
    expect(await check(join(worktrees, "sbx_2"))).toMatch(/lies inside the owner's home/);
    expect(await check(join(worktrees, CONTAINER_DIR))).toMatch(/lies inside the owner's home/);
    // Is or holds the home (which here also holds the secrets and the state, refused first).
    expect(await check(home)).toMatch(/denied path|state folder|is or holds the owner's home/);
    expect(await check(root)).toMatch(/denied path|state folder|is or holds the owner's home/);
    const bare = { ...rules, deny_paths: [], secrets_dir: join(root, "secrets"), state_dir: join(root, "state") };
    expect(await mountRefusal([{ host: home, target: home, readonly: true }], bare)).toMatch(/is or holds the owner's home/);
    expect(await mountRefusal([{ host: root, target: root, readonly: true }], { ...bare, secrets_dir: "/nonexistent/s", state_dir: "/nonexistent/t" })).toMatch(/is or holds the owner's home/);
    // Touching the secrets, the state or a denied path, even as an allowed kind.
    expect(await check(join(home, ".config"))).toMatch(/denied path/);
    expect(await check(join(home, ".ssh", "id"))).toMatch(/denied path/);
    expect(await check(join(state, "run-deps"))).toMatch(/state folder/);
    expect(await mountRefusal([{ host: repo, target: repo, readonly: true }], rules, [repo])).toMatch(/state folder/);
    expect(await mountRefusal([{ host: cache, target: cache, readonly: true }], { ...rules, caches: [cache], deny_paths: [join(cache, "_cacache")] })).toMatch(/denied path/);
    // A symlink hides nothing: its real path is what counts.
    const toSecrets = join(root, "to-secrets");
    const toDocs = join(root, "to-docs");
    symlinkSync(rules.secrets_dir, toSecrets);
    symlinkSync(join(home, "Documents"), toDocs);
    expect(await check(toSecrets)).toMatch(/denied path/);
    expect(await check(join(toSecrets, "sub"))).toMatch(/denied path/);
    expect(await check(toDocs)).toMatch(/lies inside the owner's home/);
    const linkedRun = join(root, "linked-run");
    symlinkSync(run, linkedRun);
    expect(await mountRefusal([{ host: linkedRun, target: linkedRun, readonly: false }], rules, [run])).toBeNull();
  });

  it("takes run dependencies from the lock file's run-deps entry on a hit, stores a new entry on a miss, and never mounts the cache or the host checkout's node_modules", async () => {
    const w = world();
    writeFileSync(join(w.state, "run-deps", cacheKey(w.lock), "node_modules", "from-cache"), "");
    let lock = w.lock;
    const e = engine({ exec: async (argv) => (argv.at(-1) === "package-lock.json" ? ok(lock) : ok()) });
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    const hosts = mountsOf(e.sub("run")[0]!).map((m) => m.host);
    expect(hosts.filter((p) => p.includes("node_modules") || p.includes("run-deps"))).toEqual([]);
    expect(hosts.filter((p) => p === w.repo || p.startsWith(`${w.repo}/`))).toEqual([join(w.repo, ".git", "objects")]);
    const log = { info: () => undefined, warn: () => undefined };
    const w2 = { d: { install_cache: join(w.state, "run-deps"), sandbox: sbx, toolEnv: {}, log } } as unknown as Parameters<typeof cachedInstall>[0];
    // Hit: the entry's node_modules is cloned into the run folder on the host; the install does not run.
    expect(await cachedInstall(w2, h, async () => ({ failed: "should not run" }))).toBeNull();
    expect(existsSync(join(h.workdir, "node_modules", "from-cache"))).toBe(true);
    // Miss: the install (inside the container) leaves node_modules in the run folder; it is stored as the new entry.
    lock = '{"lockfileVersion":3,"new":1}\n';
    await cachedInstall(w2, h, async () => {
      mkdirSync(join(h.workdir, "node_modules", "installed"), { recursive: true });
      return { failed: null };
    });
    expect(existsSync(join(w.state, "run-deps", cacheKey(lock), "node_modules", "installed"))).toBe(true);
    // Only the cache steps ran on the host: no engine call names the cache.
    expect(e.sub("exec").filter((c) => c.some((a) => a.includes("run-deps")))).toEqual([]);
  });

  it("stops at create with an error when the engine is missing or not running, and makes no run folder (no fallback to noop)", async () => {
    const w = world();
    const missing = engine({ version: () => Promise.reject(Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" })) });
    await expect(new ContainerSandbox(w.worktrees, w.o, missing.run).create({ repo: w.repo, branch: null, base_ref: "main" })).rejects.toThrow(ContainerEngineMissing);
    const down = engine({ version: async () => fail("Cannot connect to the Docker daemon") });
    await expect(new ContainerSandbox(w.worktrees, w.o, down.run).create({ repo: w.repo, branch: null, base_ref: "main" })).rejects.toThrow(/not available.*Cannot connect/);
    expect(missing.sub("run")).toEqual([]);
    expect(down.sub("run")).toEqual([]);
    expect(existsSync(w.worktrees) ? readdirSync(w.worktrees).filter((n) => n.startsWith("sbx_")) : []).toEqual([]);
    const noImage = engine({ image: async () => fail("No such image") });
    await expect(new ContainerSandbox(w.worktrees, w.o, noImage.run).create({ repo: w.repo, branch: null, base_ref: "main" })).rejects.toThrow(/image .* is missing: build it/);
  });

  it("runs exec inside the container: the credential by name only, its host paths as they are, the image's claude and PATH, the inner sandbox off", async () => {
    const w = world();
    const e = engine();
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    const runHome = join(w.o.homes_dir, "run_1");
    mkdirSync(join(runHome, "tmp"), { recursive: true });
    writeFileSync(join(runHome, "tmp", "prompt.md"), "p");
    const settings = JSON.stringify({ permissions: { deny: [] }, sandbox: { enabled: true, filesystem: {} } });
    await sbx.exec(h, ["/opt/bin/claude", "-p", "--settings", settings], { cwd: "sub", env: { PATH: "/host/bin", HOME: runHome, TMPDIR: join(runHome, "tmp"), ANTHROPIC_API_KEY: "sk-ant-not-on-argv" }, stdin: "hi" });
    const argv = e.sub("exec")[0]!;
    const env = e.envs[e.calls.indexOf(argv)]!;
    expect(argv.join(" ")).not.toContain("sk-ant-not-on-argv");
    expect(argv).toEqual(expect.arrayContaining(["-i", "-w", join(h.workdir, "sub"), "-e", "ANTHROPIC_API_KEY", `HOME=${runHome}`, `sf-${h.id}`, "claude"]));
    expect(argv.some((a) => a.startsWith("PATH"))).toBe(false);
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-not-on-argv");
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!).sandbox.enabled).toBe(false);
    // The run home was copied into the container's own home folder, mounted at the homes path.
    expect(readFileSync(join(w.worktrees, CONTAINER_DIR, h.id, "homes", "run_1", "tmp", "prompt.md"), "utf8")).toBe("p");
    expect(execArgv("c", "/w", ["git", "status"], {}, false).argv).toEqual(["docker", "exec", "-w", "/w", "c", "git", "status"]);
    expect(innerSandboxOff("not json")).toBe("not json");
  });

  it("refuses to run a command whose gate hook spec names a socket that is not there, so no hook allows unchecked", async () => {
    const w = world();
    const e = engine();
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    const runHome = join(w.o.homes_dir, "run_1");
    mkdirSync(runHome, { recursive: true });
    const hookDir = join(w.o.claude_config_dir, GATE_HOOKS_DIR, "run_1");
    mkdirSync(hookDir, { recursive: true });
    writeFileSync(join(hookDir, HOOK_SPEC), JSON.stringify({ socket: join(w.root, "gone", "s") }));
    await expect(sbx.exec(h, ["claude", "-p"], { env: { HOME: runHome } })).rejects.toThrow(/gate hook socket .* is not there/);
    expect(e.sub("exec").some((a) => a.includes("claude"))).toBe(false);
  });

  it.skipIf(!canListen)("makes the gate hook and tool bridge sockets reachable: the socket each names lies in a container mount, and an unreachable one stops the command", async () => {
    const w = world();
    const sockDir = mkdtempSync(join(tmpdir(), "sf-ctr-s-")); // as the runner's socket host: the worker's temp folder, never mounted
    const servers: Server[] = [];
    const listen = async (name: string) => {
      const p = join(sockDir, name);
      const srv = createServer((c) => c.end());
      servers.push(srv);
      await new Promise<void>((res) => srv.listen(p, res));
      return p;
    };
    try {
      const hookSock = await listen("h");
      const bridgeSock = await listen("b");
      const script = join(sockDir, "tool-bridge-mcp.ts");
      writeFileSync(script, "// bridge");
      let probe = ok();
      const e = engine({ exec: async (argv) => (argv.includes("-e") && argv.includes("node") ? probe : ok()) });
      const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
      const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
      const mounts = mountsOf(e.sub("run")[0]!);
      const runHome = join(w.o.homes_dir, "run_1");
      mkdirSync(runHome, { recursive: true });
      const hookDir = join(w.o.claude_config_dir, GATE_HOOKS_DIR, "run_1");
      mkdirSync(hookDir, { recursive: true });
      writeFileSync(join(hookDir, HOOK_SPEC), JSON.stringify({ socket: hookSock, run_id: "run_1" }));
      const hookCmd = `'${process.execPath}' '${join(hookDir, "hook.mjs")}' stop`;
      const settings = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: hookCmd }] }] } });
      const mcp = JSON.stringify({ mcpServers: { factory: { type: "stdio", command: process.execPath, args: [script, bridgeSock], env: {} } } });
      await sbx.exec(h, ["claude", "-p", "--settings", settings, "--mcp-config", mcp], { env: { HOME: runHome } });
      const argv = e.sub("exec").find((a) => a.includes("claude"))!;
      const inMount = (p: string) => mounts.some((m) => p === m.target || p.startsWith(`${m.target}/`));
      const own = join(w.worktrees, CONTAINER_DIR, h.id);
      // The spec file the hook reads in the container names a socket inside a mount, linked to the host's, and fails closed.
      const spec = JSON.parse(readFileSync(join(own, "claude-config", GATE_HOOKS_DIR, "run_1", HOOK_SPEC), "utf8")) as { socket: string; fail_closed: boolean; run_id: string };
      expect(inMount(spec.socket)).toBe(true);
      // A container path under RELAY_TARGET is the host file of the same name in the relay folder.
      const onHost = (p: string) => join(own, RELAY_DIR, relative(RELAY_TARGET, p));
      expect(spec.socket.startsWith(`${RELAY_TARGET}/`)).toBe(true);
      expect(statSync(onHost(spec.socket)).ino).toBe(statSync(hookSock).ino);
      expect(spec).toMatchObject({ fail_closed: true, run_id: "run_1" });
      // The bridge's socket and script are in the relay too, and the host node is the image's.
      const server = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!).mcpServers.factory as { command: string; args: string[] };
      expect(server.command).toBe("node");
      expect(server.args.every(inMount)).toBe(true);
      expect(statSync(onHost(server.args[1]!)).ino).toBe(statSync(bridgeSock).ino);
      expect(readFileSync(onHost(server.args[0]!), "utf8")).toBe("// bridge");
      expect(argv.join(" ")).not.toContain(sockDir);
      expect(argv.join(" ")).not.toContain(process.execPath);
      // Each relayed socket is probed from inside the container; one that does not answer stops the command.
      expect(e.sub("exec").filter((a) => a.includes("-e") && a.includes("node")).map((a) => a.at(-1))).toEqual(expect.arrayContaining([spec.socket, server.args[1]]));
      probe = fail("ECONNREFUSED");
      const before = e.sub("exec").filter((a) => a.includes("claude")).length;
      await expect(sbx.exec(h, ["claude", "-p", "--settings", settings], { env: { HOME: runHome } })).rejects.toThrow(/cannot be reached in the container/);
      expect(e.sub("exec").filter((a) => a.includes("claude")).length).toBe(before);
    } finally {
      for (const s of servers) s.close();
      rmSync(sockDir, { recursive: true, force: true });
    }
  });

  it("gives a run its stored Claude sessions and copies them back to the host's config, so a paused run can resume", async () => {
    const w = world();
    const key = (p: string) => p.replace(/[^a-zA-Z0-9]/g, "-");
    let own = "";
    const e = engine({
      exec: async (argv) => {
        const cwd = argv[argv.indexOf("-w") + 1]!;
        const projects = join(own, "claude-config", "projects", key(cwd));
        expect(readFileSync(join(projects, "old.jsonl"), "utf8")).toBe("old"); // copied in before the run
        writeFileSync(join(projects, "new.jsonl"), "new"); // what claude writes in the container
        return ok();
      },
    });
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    own = join(w.worktrees, CONTAINER_DIR, h.id);
    const hostProjects = join(w.o.claude_config_dir, "projects", key(h.workdir));
    mkdirSync(hostProjects, { recursive: true });
    writeFileSync(join(hostProjects, "old.jsonl"), "old");
    mkdirSync(join(w.o.claude_config_dir, "projects", "-other-run"), { recursive: true });
    writeFileSync(join(w.o.claude_config_dir, "projects", "-other-run", "x.jsonl"), "x");
    const runHome = join(w.o.homes_dir, "run_1");
    mkdirSync(runHome, { recursive: true });
    await sbx.exec(h, ["claude", "-p"], { env: { HOME: runHome } });
    expect(readFileSync(join(hostProjects, "new.jsonl"), "utf8")).toBe("new");
    expect(existsSync(join(own, "claude-config", "projects", "-other-run"))).toBe(false); // only this folder's sessions
    await sbx.destroy(h);
    expect(existsSync(join(hostProjects, "new.jsonl"))).toBe(true);
  });

  it("reattaches a paused run's folder, starting its container again when it is gone, and gives null when it cannot", async () => {
    const w = world();
    let running = "true";
    let version: () => Promise<ExecResult> = async () => ok("27.0");
    const e = engine({ container: async () => ok(running), version: () => version() });
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    expect(await sbx.reattach(h.id)).toEqual({ id: h.id, workdir: h.workdir });
    expect(e.sub("run")).toHaveLength(1);
    running = "false";
    expect(await sbx.reattach(h.id)).toEqual({ id: h.id, workdir: h.workdir });
    expect(e.sub("run")).toHaveLength(2);
    expect(mountsOf(e.sub("run")[1]!)).toEqual(mountsOf(e.sub("run")[0]!));
    version = async () => fail("Cannot connect to the Docker daemon");
    expect(await sbx.reattach(h.id)).toBeNull();
    expect(await sbx.reattach("sbx_nothere0")).toBeNull();
  });

  it("runs copyIn and copyOut through the container", async () => {
    const w = world();
    const e = engine();
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    await sbx.copyIn(h, "/host/in", "a.txt");
    await sbx.copyOut(h, "b.txt", "/host/out");
    expect(e.sub("cp")).toEqual([
      ["docker", "cp", "--", "/host/in", `sf-${h.id}:${join(h.workdir, "a.txt")}`],
      ["docker", "cp", "--", `sf-${h.id}:${join(h.workdir, "b.txt")}`, "/host/out"],
    ]);
  });

  it("removes the run's container and its own folders at destroy, and a second destroy is a no-op", async () => {
    const w = world();
    const e = engine();
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    await sbx.destroy(h);
    await sbx.destroy(h);
    expect(e.sub("rm")).toEqual([["docker", "rm", "--force", `sf-${h.id}`], ["docker", "rm", "--force", `sf-${h.id}`]]);
    expect(existsSync(h.workdir)).toBe(false);
    expect(existsSync(join(w.worktrees, CONTAINER_DIR, h.id))).toBe(false);
  });

  it("prunes on a schedule: containers whose run folder is gone, then labelled images, volumes and networks", async () => {
    const w = world();
    let now = Date.UTC(2026, 11, 12);
    const e = engine({ ps: async () => ok("sf-sbx_0000dead\nsf-sbx_live0000\n") });
    mkdirSync(join(w.worktrees, "sbx_live0000"), { recursive: true });
    const sbx = new ContainerSandbox(w.worktrees, { ...w.o, clock: { now: () => new Date(now) } }, e.run);
    await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    expect(e.sub("rm")).toEqual([["docker", "rm", "--force", "sf-sbx_0000dead"]]);
    for (const what of ["image", "volume", "network"]) expect(e.sub(what).filter((c) => c[2] === "prune")).toEqual([["docker", what, "prune", "--force", "--filter", `label=${LABEL}`]]);
    await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    expect(e.sub("ps")).toHaveLength(1); // not due yet
    now += PRUNE_EVERY_MS;
    await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    expect(e.sub("ps")).toHaveLength(2);
  });

  it("caps the labelled images' disk use: keeps newest first and the image in use, removes the rest over the cap", async () => {
    const w = world();
    const GiB = 1024 ** 3;
    const sizes: Record<string, number> = { "sha256:cur": 15 * GiB, "sha256:mid": 10 * GiB, "sha256:old": GiB };
    const e = engine({
      image: async (argv) => {
        if (argv[2] === "inspect" && argv.includes("{{.Id}}")) return ok("sha256:cur\n"); // the image in use
        if (argv[2] === "ls") return ok("sha256:mid\nsha256:cur\nsha256:old\n");
        if (argv[2] === "inspect") return ok(argv.slice(5).map((id) => String(sizes[id])).join("\n"));
        return ok();
      },
    });
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    expect(IMAGE_DISK_CAP_BYTES).toBeGreaterThan(sizes["sha256:cur"]!);
    expect(e.sub("image").filter((c) => c[2] === "ls")).toEqual([["docker", "image", "ls", "--no-trunc", "--quiet", "--filter", `label=${LABEL}`]]);
    expect(e.sub("image").filter((c) => c[2] === "rm")).toEqual([["docker", "image", "rm", "sha256:mid"]]);
  });

  it("calls the engine only from its implementation file, and only the plugin descriptor imports it", () => {
    const src = join(import.meta.dirname, "..", "src");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
    const all = files(src).map((f) => ({ f: relative(src, f), text: readFileSync(f, "utf8") }));
    expect(all.filter(({ text }) => /["'`]docker["'`\s]/.test(text)).map(({ f }) => f)).toEqual([join("impl", "sandbox", "container-sandbox.ts")]);
    expect(all.filter(({ text }) => /from\s+["'][^"']*container-sandbox\.js["']/.test(text)).map(({ f }) => f)).toEqual([join("impl", "sandbox", "container.plugin.ts")]);
  });

  it("is discovered with noop still selectable and still the default", () => {
    const sandbox = REGISTRY.sandbox;
    expect(Object.keys(sandbox.plugins)).toEqual(expect.arrayContaining(["noop", "container"]));
    expect(sandbox.defaults.fallback).toBe("noop");
  });
});
