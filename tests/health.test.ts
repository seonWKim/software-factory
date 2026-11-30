// GET /api/health: one implementation (doctorChecks) behind doctor and the API,
// no store access on the health path, a 60-second limit with one shared in-flight run, and egress-scanned messages.

import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Loaded, loadConfig } from "../src/load-config.js";
import { Plugins } from "../src/plugin-set.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { GitHubCredentials } from "../src/interfaces/github-credentials.js";
import { type Secret, secretName } from "../src/interfaces/secret-store.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import { REGISTRY, type Registry, withPlugin } from "../src/plugins.js";
import { type Check, checkLine, checkStatus, checksExitCode, doctor, doctorChecks, SECRET_WORDS, secretChecks } from "../src/setup.js";
import { credentialPlain, sandboxChecks as linesToChecks } from "../src/core/health-check.js";
import { MODEL_CREDENTIAL } from "../src/impl/claude/claude-shared.js";
import { SANDBOX_LINES, type SandboxEnforcement } from "../src/impl/runner/os-sandbox.js";
import { MemorySecretStore } from "./helpers/fakes/secrets.js";
import { buildStatsStore } from "../src/compose.js";
import { HEALTH_MIN_INTERVAL_MS, HealthMonitor, reportRows } from "../src/ui/health.js";
import { type UiDeps, type UiResponse, respond } from "../src/ui/server.js";
import { fakeGitHubAccess } from "./helpers/fakes/github.js";
import { BACKENDS } from "./helpers/store.js";

const REPO_ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
/** A secret the fake GitHub login declares, so the scanner knows its value. */
const FAKE_GH_KEY = secretName("FAKE_GH_KEY");

afterEach(() => {  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The page's whole request handling without a socket (respond() is what startUi runs per request). */
async function get(d: UiDeps, path: string): Promise<UiResponse> {
  return respond(d, { method: "GET", url: path, host: "127.0.0.1:4310" });
}

/** A store for the health path: every call is recorded and throws, so a test can show none is made. */
function untouchedStore(calls: string[]): FactoryStore {
  return new Proxy({} as FactoryStore, {
    get(_t, prop) {
      if (prop === "then") return undefined; // not a thenable
      const name = String(prop);
      return async () => {
        calls.push(name);
        throw new Error(`store.${name} called on the health path`);
      };
    },
  });
}

function secret(value: string): Secret {
  return { name: secretName("GITHUB_TOKEN"), reveal: () => value, toString: () => "[secret]", toJSON: () => "[secret]" };
}

/** GitHub over a stubbed fetch: the repo (push allowed, no expiry header) and which labels exist. */
function stubGitHub(labels: Set<string>): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url).pathname;
    const label = path.split("/labels/")[1];
    if (label === undefined) return new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 });
    return labels.has(decodeURIComponent(label)) ? new Response("{}", { status: 200 }) : new Response("Not Found", { status: 404 });
  });
}

interface Setup {
  loaded: Loaded;
  storeCalls: string[];
  ghKey: string;
}

/**
 * A throwaway repo root with the SQLite store plugin replaced by `untouchedStore`, a fake GitHub login over a
 * stubbed fetch (its credentials fail with `tokenError` when given), and a real env-file secret file holding `fileExtra`.
 */
async function setupDoctor(opts: { tokenError?: Error; fileExtra?: string; ghKey?: string; labels?: string[] } = {}): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "sf-health-"));
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  const plugins = { ...(REAL.plugins as Record<string, unknown>), github_auth: "fake-gh", updater: "none" };
  writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...REAL, plugins, state_dir: "state", worktrees_dir: "wt" }));

  const ghKey = opts.ghKey ?? `key-${randomBytes(8).toString("hex")}`;
  const secretsDir = mkdtempSync(join(tmpdir(), "sf-health-secrets-"));
  const file = join(secretsDir, ".env");
  writeFileSync(file, `CLAUDE_CODE_OAUTH_TOKEN=oauth-${randomBytes(8).toString("hex")}\n${FAKE_GH_KEY}=${ghKey}\n${opts.fileExtra ?? ""}`, { mode: 0o600 });
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", file);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  // `claude --version` finds nothing: a deterministic FAIL, and no process is started.
  vi.stubEnv("PATH", mkdtempSync(join(tmpdir(), "sf-empty-path-")));

  const storeCalls: string[] = [];
  let registry: Registry = withPlugin(REGISTRY, "store", "sqlite", () => untouchedStore(storeCalls));
  const tokenError = opts.tokenError;
  const creds: GitHubCredentials = {
    token: async () => {
      if (tokenError) throw tokenError;
      return secret("tok");
    },
    grant: () => null,
  };
  registry = withPlugin(registry, "github_auth", "fake-gh", () => fakeGitHubAccess(creds), [{ name: FAKE_GH_KEY, purpose: "test" }]);
  stubGitHub(new Set(opts.labels ?? ["factory", "sf: triaging"]));
  return { loaded: await loadConfig(dir, { registry }), storeCalls, ghKey };
}

async function uiFor(loaded: Loaded, clock = new FakeClock()) {
  const p = new Plugins(loaded);
  const scanner = await p.scanner(await p.secrets());
  const store = new SqlFactoryStore(new SqliteDriver(":memory:"), clock);
  await store.migrate();
  const d: UiDeps = { store, scanner, clock, lease_ms: 60_000, health: new HealthMonitor(() => doctorChecks(loaded), clock) };
  return { port: d, clock };
}

describe("health: one implementation behind doctor and the page", () => {
  it("GET /api/health returns doctorChecks' checks, in order, with the same results and messages", async () => {
    const { loaded } = await setupDoctor();
    const expected = await doctorChecks(loaded);
    // The fixture covers all three results.
    expect(new Set(expected.map(checkStatus))).toEqual(new Set(["ok", "warn", "fail"]));

    const { port } = await uiFor(loaded);
    const res = await get(port, "/api/health");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    const report = JSON.parse(res.body) as { checked_at: string; checks: { status: string; msg: string; detail?: string }[] };
    expect(Number.isNaN(Date.parse(report.checked_at))).toBe(false);
    expect(report.checks).toEqual(reportRows(expected));
    // Every doctor line is still in the report, in order: as the row's text, or behind its Details (of the labels, the missing ones).
    const raw = report.checks.flatMap((c) => (c.detail ?? c.msg).split("\n"));
    expect(raw).toEqual(expected.filter((c) => !(c.label && c.ok)).map((c) => c.msg));
  });

  it("the report says each changed check in plain words, with no file path outside Details (design 09-health, 2026-11-20)", async () => {
    const { loaded } = await setupDoctor();
    const { port } = await uiFor(loaded);
    const { checks } = JSON.parse((await get(port, "/api/health")).body) as { checks: { status: string; msg: string; detail?: string }[] };
    const secretRow = checks.find((c) => c.msg === "Your secret file is private")!;
    expect(secretRow).toMatchObject({ status: "ok", detail: expect.stringContaining(`secret file at ${loaded.secretsFile} is private`) });
    // Eight of the nine status labels are missing in the fixture: one warn row, the names behind Details.
    const labels = checks.filter((c) => c.msg.startsWith("GitHub labels:"));
    expect(labels).toEqual([{ status: "warn", msg: "GitHub labels: 8 missing (run: npm run setup)", detail: expect.stringContaining('status label "sf: incomplete" exists') }]);
    expect(checks.some((c) => c.msg.startsWith("status label"))).toBe(false);
    expect(checks.find((c) => c.msg.startsWith("Config file:"))!.msg).toBe("Config file: the repository's own");
    for (const c of checks) expect(c.msg).not.toMatch(/(^|[\s(])~?\/[\w.-]+\//);
  });

  it("reportRows: all labels present is one ok row; a non-private secret file names no path; any other path goes behind Details", () => {
    const label = (name: string, ok: boolean): Check => ({ ok, msg: `status label "${name}" exists`, label: name, ...(!ok && { warn: true }) });
    const rows = reportRows([
      { ok: true, msg: "first" },
      label("sf: a", true),
      { ok: false, msg: "secret file at /home/u/.env is private (mode 644; run: chmod 600 /home/u/.env)", plain: "Your secret file can be read by other users; the fix is in Details" },
      label("sf: b", true),
      { ok: true, msg: "toolchain cache /home/u/.gradle exists (read-only for agents)" },
    ]);
    expect(rows).toEqual([
      { status: "ok", msg: "first" },
      { status: "ok", msg: "GitHub labels: all present", detail: 'status label "sf: a" exists\nstatus label "sf: b" exists' },
      { status: "fail", msg: "Your secret file can be read by other users; the fix is in Details", detail: "secret file at /home/u/.env is private (mode 644; run: chmod 600 /home/u/.env)" },
      { status: "ok", msg: "toolchain cache (path in Details) exists (read-only for agents)", detail: "toolchain cache /home/u/.gradle exists (read-only for agents)" },
    ]);
    expect(reportRows([label("sf: a", false), label("sf: b", true)])).toEqual([
      { status: "warn", msg: "GitHub labels: 1 missing (run: npm run setup)", detail: 'status label "sf: a" exists' },
    ]);
  });

  it("doctor and the health API show each per-project setting's effective value and source layer (design 2026-11-01)", async () => {
    const { loaded } = await setupDoctor();
    const { owner, name } = loaded.config.repo;
    const lines = (await doctorChecks(loaded)).filter((c) => c.msg.startsWith("setting for ")).map(checkLine);
    expect(lines).toContain(`ok    setting for ${owner}/${name}: max_attempts = 3 (defaults)`);
    expect(lines).toContain(`ok    setting for ${owner}/${name}: budgets = no limits (built-in)`);
    expect(lines).toHaveLength(5);

    const { port } = await uiFor(loaded);
    const health = JSON.parse((await get(port, "/api/health")).body) as { checks: { msg: string }[] };
    const msgs = health.checks.map((c) => c.msg);
    expect(msgs).toContain(`setting for ${owner}/${name}: max_attempts = 3 (defaults)`);
    expect(msgs).toContain(`setting for ${owner}/${name}: max_diff_lines = 5000 (defaults)`);
  });

  it("doctor prints one line per check in the same format, and exits 1 only on FAIL", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { loaded } = await setupDoctor();
    const checks = await doctorChecks(loaded);
    log.mockClear();
    const code = await doctor(loaded, buildStatsStore);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual(checks.map(checkLine));
    expect(code).toBe(1); // claude CLI not found

    expect(checkLine({ ok: true, msg: "a" })).toBe("ok    a");
    expect(checkLine({ ok: false, msg: "b", warn: true })).toBe("warn  b");
    expect(checkLine({ ok: false, msg: "c" })).toBe("FAIL  c");
    expect(checksExitCode([{ ok: true, msg: "a" }, { ok: false, msg: "b", warn: true }])).toBe(0);
    expect(checksExitCode([{ ok: true, msg: "a" }, { ok: false, msg: "c" }])).toBe(1);
    expect(checksExitCode([])).toBe(0);
  });

  it("a failing check shows as fail in the API", async () => {
    const { loaded } = await setupDoctor({ labels: [] });
    const { port } = await uiFor(loaded);
    const report = JSON.parse((await get(port, "/api/health")).body) as { checks: { status: string; msg: string }[] };
    expect(report.checks).toContainEqual({ status: "fail", msg: 'label "factory" exists (run: npm run setup)' });
  });

  it("opening the API makes no model call", async () => {
    const { loaded } = await setupDoctor();
    let calls = 0;
    const registry = withPlugin(loaded.registry, "llm", "counting", () => {
      calls++;
      throw new Error("no model call on the health path");
    });
    const { port } = await uiFor({ ...loaded, registry, plugins: { ...loaded.plugins, llm: "counting" } });
    await get(port, "/api/health");
    expect(calls).toBe(0);
  });
});

// The model credential and sandbox checks in plain words (design 09-health, 2026-11-23): a sentence with no variable name,
// command or URL, the raw doctor line behind Details; the sandbox lines of one cause are one row; doctor's lines are unchanged.
const OFF_WHY = "Claude Code's sandbox is off on this host: sandbox is enabled but dependencies are missing: bubblewrap (bwrap) not installed, socat not installed · install missing tools (e.g. apt install bubblewrap socat) or see https://code.claude.com/docs/en/sandboxing";
const box = (enforced: boolean, why: string): SandboxEnforcement => ({ reads: { enforced, why }, writes: { enforced, why }, network: { enforced, why } });
/** doctorChecks' sandbox lines for a probe result. */
const sandboxChecks = (b: SandboxEnforcement) => linesToChecks(SANDBOX_LINES.map((line) => ({ line, ...b[line] })));
const RAW = [/[A-Z]+_[A-Z_]+/, /npm run|apt install/, /https?:\/\//];

describe("health: the model credential and sandbox checks in plain words", () => {
  it("doctor prints the same credential and sandbox lines as before", async () => {
    const missing = await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore(), SECRET_WORDS);
    expect(missing.map(checkLine)).toEqual(["FAIL  model credential missing: one of CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY (run: npm run setup)"]);
    // The check tests/ui-health-checks.test.tsx builds by hand (that jsdom test cannot load src/setup.ts).
    expect(missing).toEqual([{ ok: false, msg: missing[0]!.msg, ...credentialPlain(false) }]);
    const present = await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore({ ANTHROPIC_API_KEY: "k" }), SECRET_WORDS);
    expect(present.map(checkLine)).toEqual(["ok    model credential present (ANTHROPIC_API_KEY)"]);
    expect(sandboxChecks(box(false, OFF_WHY)).map(checkLine)).toEqual(["reads", "writes", "network"].map((k) => `warn  sandbox ${k}: not OS-enforced, so auto mode is refused (${OFF_WHY})`));
    expect(sandboxChecks(box(true, "probe ok")).map(checkLine)).toEqual(["reads", "writes", "network"].map((k) => `ok    sandbox ${k}: OS-enforced (probe ok)`));
  });

  it("each check has a plain sentence with no variable name, command or URL", async () => {
    const checks = [
      ...(await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore(), SECRET_WORDS)),
      ...(await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore({ ANTHROPIC_API_KEY: "k" }), SECRET_WORDS)),
      ...sandboxChecks(box(false, OFF_WHY)),
      ...sandboxChecks(box(true, "probe ok")),
    ];
    for (const c of checks) {
      expect(c.plain).toBeTruthy();
      for (const re of RAW) expect(c.plain).not.toMatch(re);
    }
  });

  it("reportRows: the three sandbox warnings of one cause are one row; the credential row offers the dialog, raw text behind Details", async () => {
    const credential = await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore(), SECRET_WORDS);
    const sandbox = sandboxChecks(box(false, OFF_WHY));
    const rows = reportRows([{ ok: true, msg: "first" }, ...credential, ...sandbox, { ok: true, msg: "last" }]);
    expect(rows).toEqual([
      { status: "ok", msg: "first" },
      { status: "fail", msg: expect.any(String), detail: credential[0]!.msg, action: "add_model_credential" },
      { status: "warn", msg: "Auto mode is off: this computer has no OS sandbox. Details: how to install it", detail: sandbox.map((c) => c.msg).join("\n") },
      { status: "ok", msg: "last" },
    ]);
    for (const r of rows) for (const re of RAW) expect(r.msg).not.toMatch(re);
  });

  it("reportRows: sandbox lines of different causes stay apart, one row per cause", () => {
    const mixed: SandboxEnforcement = { reads: { enforced: true, why: "a" }, writes: { enforced: false, why: "b" }, network: { enforced: false, why: "b" } };
    const rows = reportRows(sandboxChecks(mixed));
    expect(rows.map((r) => r.status)).toEqual(["ok", "warn"]);
    expect(rows[1]!.detail!.split("\n")).toEqual(["sandbox writes: not OS-enforced, so auto mode is refused (b)", "sandbox network: not OS-enforced, so auto mode is refused (b)"]);
  });
});

describe("health: the store is not touched", () => {
  it("doctor and the health API make no store call: no migrate(), no write, no read", async () => {
    const { loaded, storeCalls } = await setupDoctor();
    const { port } = await uiFor(loaded);
    await get(port, "/api/health");
    await doctorChecks(loaded);
    expect(storeCalls).toEqual([]);
  });

  it("SqlFactoryStore.schemaVersion on an unmigrated SQLite file creates nothing", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "sf-health-db-")), "f.db");
    const driver = new SqliteDriver(path);
    const store = new SqlFactoryStore(driver, new FakeClock());
    const v = await store.schemaVersion();
    expect(v.applied).toBe(0);
    expect(v.latest).toBeGreaterThan(0);
    expect(await driver.all("SELECT name FROM sqlite_master")).toEqual([]);
    await store.close();
  });

  for (const b of BACKENDS) {
    it(`${b.name}: schemaVersion after migrate() reports the latest version`, async () => {
      const { store } = await b.make();
      const v = await store.schemaVersion();
      expect(v.applied).toBe(v.latest);
      expect(v.latest).toBeGreaterThan(0);
    });
  }
});

describe("health: messages pass through the Withholder", () => {
  it("canary: a secret value planted in the secret file is not in the API response", async () => {
    const canary = `canary-${randomBytes(12).toString("hex")}`;
    const { loaded } = await setupDoctor({ fileExtra: `GITHUB_TOKEN=${canary}\n` });
    const { port } = await uiFor(loaded);
    expect((await get(port, "/api/health")).body).not.toContain(canary);
  });

  it("canary: a secret value in a check's error message is withheld from the API response", async () => {
    const password = `key-${randomBytes(12).toString("hex")}`;
    const { loaded } = await setupDoctor({ ghKey: password, tokenError: new Error(`bad key ${password}`) });
    // The check itself carries the secret: only the Withholder keeps it off the page.
    expect((await doctorChecks(loaded)).some((c) => c.msg.includes(password))).toBe(true);

    const { port } = await uiFor(loaded);
    const api = await get(port, "/api/health");
    expect(api.body).not.toContain(password);
    const report = JSON.parse(api.body) as { checks: { status: string; msg: string }[] };
    expect(report.checks).toContainEqual({ status: "fail", msg: "[withheld: known_secret]" });
  });
});

describe("health: at most one run per 60 seconds per UI process", () => {
  /** A run function that counts calls and finishes when `release` is called. */
  function gated() {
    let n = 0;
    let release: () => void = () => undefined;
    const run = async (): Promise<Check[]> => {
      n++;
      await new Promise<void>((r) => (release = r));
      return [{ ok: true, msg: `run ${n}` }];
    };
    return { run, count: () => n, release: () => release() };
  }

  async function page(run: () => Promise<Check[]>) {
    const clock = new FakeClock();
    const store = new SqlFactoryStore(new SqliteDriver(":memory:"), clock);
    await store.migrate();
    const d: UiDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 60_000, health: new HealthMonitor(run, clock) };
    return { port: d, clock };
  }

  it("repeated API requests share one run per 60 s", async () => {
    let n = 0;
    const { port, clock } = await page(async () => [{ ok: true, msg: `run ${++n}` }]);
    await get(port, "/api/health");
    await get(port, "/api/health");
    expect(n).toBe(1);

    clock.advance(HEALTH_MIN_INTERVAL_MS - 1);
    expect(JSON.parse((await get(port, "/api/health")).body).checks).toEqual([{ status: "ok", msg: "run 1" }]);
    expect(n).toBe(1);

    clock.advance(1);
    expect(JSON.parse((await get(port, "/api/health")).body).checks).toEqual([{ status: "ok", msg: "run 2" }]);
    expect(n).toBe(2);
  });

  it("requests that arrive during a run wait for it and start no other", async () => {
    const g = gated();
    const { port, clock } = await page(g.run);
    const pending = [get(port, "/api/health"), get(port, "/api/health")];
    await vi.waitFor(() => expect(g.count()).toBe(1));
    clock.advance(2 * HEALTH_MIN_INTERVAL_MS); // even past the limit, a running check is shared
    pending.push(get(port, "/api/health"));
    await new Promise((r) => setTimeout(r, 20));
    expect(g.count()).toBe(1);
    g.release();
    const results = await Promise.all(pending);
    expect(g.count()).toBe(1);
    for (const r of results) expect(r.body).toContain("run 1");
  });

  it("a run that throws shows one FAIL and still counts toward the limit", async () => {
    let n = 0;
    const { port } = await page(async () => {
      n++;
      throw new Error("GitHub GET /labels → 500");
    });
    const report = JSON.parse((await get(port, "/api/health")).body) as { checks: unknown[] };
    expect(report.checks).toEqual([{ status: "fail", msg: "health checks could not finish: GitHub GET /labels → 500" }]);
    await get(port, "/api/health");
    expect(n).toBe(1);
  });
});

describe("health: a write only marks the stored report stale (design 09-health)", () => {
  function served() {
    const clock = new FakeClock();
    let n = 0;
    const monitor = new HealthMonitor(async () => [{ ok: true, msg: `run ${++n}` }], clock);
    monitor.serveStored();
    return { monitor, clock, runs: () => n };
  }
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const scanner = new PatternEgressScanner(async () => []);

  it("a write starts no run; the next read starts one and answers the stored report with refreshing: true", async () => {
    const { monitor, runs } = served();
    await monitor.report(scanner);
    await settle();
    expect(runs()).toBe(1);
    monitor.refreshNow();
    await settle();
    expect(runs()).toBe(1);
    const read = await monitor.report(scanner);
    expect(read).toMatchObject({ refreshing: true, pending: false });
    expect(read.checks).toEqual([{ status: "ok", msg: "run 1" }]);
    await settle();
    expect(runs()).toBe(2);
  });

  it("with no read after a write, time passing starts no run: no timer", async () => {
    const { monitor, clock, runs } = served();
    await monitor.report(scanner);
    await settle();
    monitor.refreshNow();
    clock.advance(10 * HEALTH_MIN_INTERVAL_MS);
    await settle();
    expect(runs()).toBe(1);
  });
});

