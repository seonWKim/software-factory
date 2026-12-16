import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HttpNetworkProbe, probeTargets } from "../src/impl/network-probe/http-network-probe.js";
import type { Selection } from "../src/plugin-api.js";
import { REGISTRY } from "../src/plugins.js";
import type { ExecResult } from "../src/shared/sandbox.js";
import type { ProcessRunner } from "../src/impl/sandbox/noop-sandbox.js";
import { ContainerSandbox, type ContainerOptions } from "../src/impl/sandbox/container-sandbox.js";
import { DENIED, PROXY, PROXY_PORT, allowedHosts, deniedHosts, networkName, probeAllowlist, proxyName, runIdOf } from "../src/impl/sandbox/container-network.js";
import { tempDir } from "./helpers/temp-dir.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
const ok = (stdout = ""): ExecResult => ({ exit_code: 0, signal: null, stdout, stderr: "", timed_out: false });

/** A factory repo with one commit and the folders a loaded config names. */
function world(allow?: readonly string[]) {
  const root = tempDir("sf-ctr-net-", { real: true });
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "init");
  const state = join(root, "state");
  const warns: { msg: string; fields: unknown }[] = [];
  const log = { warn: (msg: string, fields?: unknown) => warns.push({ msg, fields }), info: () => {}, error: () => {}, debug: () => {} };
  const o: ContainerOptions = {
    caches: [],
    deny_paths: [],
    secrets_dir: join(root, "secrets"),
    state_dir: state,
    home: join(root, "home"),
    homes_dir: join(state, "agents", "homes"),
    claude_config_dir: join(state, "agents", "claude-config"),
    local: true,
    clock: { now: () => new Date(Date.UTC(2026, 11, 15)) },
    log: log as unknown as NonNullable<ContainerOptions["log"]>,
    ...(allow ? { allow } : {}),
  };
  return { repo, o, warns, worktrees: join(root, "worktrees") };
}

/** The fake ProcessRunner as engine: records every argv, answers `logs` with `proxyLog`, everything else with success. */
function engine(proxyLog = "") {
  const calls: (readonly string[])[] = [];
  const run: ProcessRunner = async (argv) => {
    calls.push(argv);
    return argv[2] === "logs" ? ok(proxyLog) : ok();
  };
  return { run, calls, sub: (...words: string[]) => calls.filter((c) => words.every((w, i) => c[i + 1] === w)) };
}

const flag = (argv: readonly string[], name: string): string[] => argv.flatMap((a, i) => (argv[i - 1] === name ? [a] : []));

const base = { sandbox: "noop", secrets: "env-file", egress: "pattern", storage: "fs", capability: "list-all", clock: "system" };
const sel = (over: Partial<Selection>): Selection => ({ ...base, ...over }) as Selection;

describe("container sandbox network", { timeout: 30_000 }, () => {
  it("takes the allowlist from the http network probe's targets (probeTargets), as host:port pairs, with no second list", async () => {
    // The path the container plugin takes: the registry's `http` network probe, built from the loaded config.
    const allowFor = async (plugins: Selection, file: object) =>
      probeAllowlist(await REGISTRY.network_probe.plugins.http!({ loaded: { plugins, file } } as never));
    const github = sel({ broker: "github", source: "local", runner: "claude-code", llm: "claude-cli" });
    expect(await allowFor(github, {})).toEqual(allowedHosts(probeTargets(github, {})));
    expect(await allowFor(github, {})).toEqual(["api.github.com:443", "api.anthropic.com:443"]);
    const file = { openai_compatible: { base_url: "http://LLM.corp.example:8080/v1", models: { cheap: "a", standard: "b", strong: "c" } } };
    const openai = sel({ broker: "local", source: "local", runner: "openai-compatible", llm: "openai-compatible" });
    expect(await allowFor(openai, file)).toEqual(["llm.corp.example:8080"]);
    expect(await allowFor(sel({ broker: "local", source: "local", runner: "scripted", llm: "none" }), {})).toEqual([]);
    expect(probeAllowlist(undefined)).toEqual([]); // no http probe: no network
    expect(probeAllowlist(new HttpNetworkProbe(["not a url", "https://a.example", "https://a.example/x"]))).toEqual(["a.example:443"]);
  });

  it("a run with no allowlist gets no network at all: --network none, no proxy, no network made", async () => {
    for (const allow of [undefined, []]) {
      const w = world(allow);
      const e = engine();
      const h = await new ContainerSandbox(w.worktrees, w.o, e.run).create({ repo: w.repo, branch: null, base_ref: "main" });
      const [run] = e.sub("run");
      expect(flag(run!, "--network")).toEqual(["none"]);
      expect(run!.some((a) => /PROXY/i.test(a))).toBe(false);
      expect(e.sub("network", "create")).toEqual([]);
      expect(e.calls.some((c) => c.includes(proxyName(h.id)))).toBe(false);
    }
  });

  it("with an allowlist, the run sits on an internal network whose one way out is a proxy allowing only the listed hosts", async () => {
    const allow = ["api.github.com:443", "api.anthropic.com:443"];
    const w = world(allow);
    const e = engine();
    const h = await new ContainerSandbox(w.worktrees, { ...w.o, user: "501:20" }, e.run).create({ repo: w.repo, branch: null, base_ref: "main" });
    const net = networkName(h.id), proxy = proxyName(h.id);
    expect(e.sub("network", "create")).toEqual([["docker", "network", "create", "--internal", "--label", expect.stringMatching(/^software-factory\.sandbox=/), net]]);
    const [create] = e.sub("container", "create");
    expect(flag(create!, "--name")).toEqual([proxy]);
    expect(flag(create!, "--network")).toEqual(["bridge"]);
    expect(flag(create!, "--cap-drop")).toEqual(["ALL"]);
    expect(flag(create!, "--user")).toEqual(["501:20"]);
    expect(create!.slice(-4)).toEqual(["node", "-e", PROXY, JSON.stringify(allow)]);
    expect(e.sub("network", "connect")).toEqual([["docker", "network", "connect", net, proxy]]);
    expect(e.sub("container", "start")).toEqual([["docker", "container", "start", proxy]]);
    const [run] = e.sub("run");
    expect(flag(run!, "--network")).toEqual([net]);
    const url = `http://${proxy}:${PROXY_PORT}`;
    expect(flag(run!, "--env")).toEqual(expect.arrayContaining([`HTTPS_PROXY=${url}`, `HTTP_PROXY=${url}`, `https_proxy=${url}`, `http_proxy=${url}`]));
    // The network and proxy are made before the run container starts, and the proxy joins the network before it runs.
    const at = (c: readonly string[] | undefined) => e.calls.indexOf(c!);
    expect(at(e.sub("network", "create")[0])).toBeLessThan(at(create));
    expect(at(e.sub("network", "connect")[0])).toBeLessThan(at(e.sub("container", "start")[0]));
    expect(at(e.sub("container", "start")[0])).toBeLessThan(at(run));
  });

  it("the proxy refuses any host not on the list with a 403 naming it, and logs it", () => {
    expect(PROXY).toContain("allow.has(k)");
    expect(PROXY).toContain("403");
    expect(PROXY).toContain(DENIED);
    expect(PROXY).toContain(`listen(${PROXY_PORT})`);
    expect(deniedHosts(`${DENIED}evil.example:443\nother line\n${DENIED}evil.example:443\n${DENIED}x.example:80\n`)).toEqual(["evil.example:443", "x.example:80"]);
  });

  it("destroy reports the refused hosts in the run log, then removes the proxy and the network", async () => {
    const w = world(["api.anthropic.com:443"]);
    const e = engine(`${DENIED}evil.example:443\n`);
    const sbx = new ContainerSandbox(w.worktrees, w.o, e.run);
    const h = await sbx.create({ repo: w.repo, branch: null, base_ref: "main" });
    const before = e.calls.length;
    await sbx.destroy(h);
    const after = e.calls.slice(before);
    expect(after.map((c) => c.slice(1, 3).join(" "))).toEqual(["rm --force", "container logs", "container rm", "network rm"]);
    expect(after[3]).toEqual(["docker", "network", "rm", networkName(h.id)]);
    expect(w.warns).toEqual([{ msg: expect.stringContaining("refused"), fields: expect.objectContaining({ sandbox_id: h.id, hosts: "evil.example:443" }) }]);
  });

  it("prune keeps a live run's proxy: its name maps back to the run folder", () => {
    expect(runIdOf(proxyName("sbx_live0000"))).toBe("sbx_live0000");
    expect(runIdOf("sf-sbx_live0000")).toBe("sbx_live0000");
  });

  it("noop stays the default sandbox; container stays opt-in", () => {
    expect(REGISTRY.sandbox.defaults.fallback).toBe("noop");
    const config = JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")) as { plugins?: { sandbox?: string } };
    expect(config.plugins?.sandbox).not.toBe("container");
  });
});
