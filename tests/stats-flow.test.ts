import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import statsCommand from "../src/cli/handlers/stats/stats.command.js";
import { flowLines, flowRange } from "../src/cli/handlers/stats/stats-flow.js";
import type { Loaded } from "../src/compose.js";
import { buildCliWiring } from "../src/cli-wiring.js";
import { loadConfig } from "../src/load-config.js";
import { Plugins } from "../src/plugin-set.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { tempDir } from "./helpers/temp-dir.js";

// `factory stats --flow` (design 06-efficiency): the efficiency handler's flow blocks as text, or its whole answer as JSON.

const REPO_ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
const SOURCE = readFileSync(join(REPO_ROOT, "src", "cli", "handlers", "stats", "stats.command.ts"), "utf8");

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A code root with the checked-in config on SQLite and a migrated, empty store. */
async function codeRoot(): Promise<string> {
  const root = tempDir("sf-stats-flow-", { real: true });
  for (const p of ["triage", "implement", "review"]) write(join(root, "prompts", `${p}.md`), `${p} base\n`);
  const file = { ...REAL, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), awake: "none" }, repo: { ...(REAL.repo as object), path: root }, state_dir: "state", worktrees_dir: "wt" };
  write(join(root, "factory.config.json"), JSON.stringify(file));
  write(join(root, "secrets", ".env"), "GITHUB_TOKEN=gh\n");
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(root, "secrets", ".env"));
  mkdirSync(join(root, "state", "db"), { recursive: true });
  const p = new Plugins(await loadConfig(root));
  const store = await p.store(await p.secrets(), new FakeClock());
  await store.migrate();
  await store.close();
  return root;
}

async function run(args: string[], root: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  try {
    const code = await statsCommand.run(args, { name: "stats", usage: statsCommand.usage, wiring: buildCliWiring(), load: (): Promise<Loaded> => loadConfig(root) });
    return { code, out, err };
  } finally {
    vi.mocked(console.log).mockRestore();
    vi.mocked(console.error).mockRestore();
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const HOUR = 3_600_000;
const split = (causes: Record<string, { hours: number; share: number | null; counted: boolean } | null>) => ({ hours: 5, causes, owner_reasons: {} });
const answer = {
  range: { from: "2026-12-04T00:00:00.000Z", to: "2026-12-11T00:00:00.000Z" },
  flow: {
    lead: { p50: 5 * HOUR, p90: 72 * HOUR },
    waits: { finished: split({ owner: { hours: 2, share: 0.4, counted: true }, ci: null }), open: split({ queued: { hours: 3, share: 0.6, counted: true }, owner: null }) },
  },
  capacity: { utilization: "not recorded" },
  run_waits: { causes: { backoff: { hours: 1.5, by_kind: {} }, lanes_busy: "not recorded" } },
  failures: { by_code: [{ error_code: "E_TIMEOUT", failure_class: "transient", count: 3, worker_hours: 2.25 }] },
  files: { by_runs: Array.from({ length: 12 }, (_, i) => ({ path: `src/f${i}.ts`, count: 20 - i })) },
};

describe("flowLines", () => {
  const text = flowLines(answer as never).join("\n");

  it("prints lead time p50 and p90 in readable units", () => {
    expect(text).toContain("Lead time: p50 5.0 h, p90 3.0 d");
  });

  it("prints the wait table twice, 'no data' for a cause with none", () => {
    expect(text).toContain("Waits by cause, finished items");
    expect(text).toContain("Waits by cause, open items");
    expect(text).toContain("owner: 2.0 h, 40%");
    expect(text).toContain("ci: no data");
    expect(text).toContain("queued: 3.0 h, 60%");
  });

  it("prints 'not recorded' as it is for utilization and queued-run waits", () => {
    expect(text).toContain("Utilization: not recorded");
    expect(text).toContain("backoff: 1.5 h");
    expect(text).toContain("lanes_busy: not recorded");
  });

  it("prints failures by code with class, count and worker-hours", () => {
    expect(text).toContain("E_TIMEOUT (transient): 3, 2.3 worker-hours");
  });

  it("prints the top 10 hotspot files with their counts", () => {
    expect(text).toContain("src/f0.ts: 20");
    expect(text).toContain("src/f9.ts: 11");
    expect(text).not.toContain("src/f10.ts");
  });
});

describe("factory stats --flow", () => {
  it("takes 24h, 7d, 30d and 90d, default 7d, and nothing else", () => {
    expect(flowRange([])).toBe("7d");
    for (const r of ["24h", "7d", "30d", "90d"]) expect(flowRange(["--range", r])).toBe(r);
    expect(flowRange(["--range=30d"])).toBe("30d");
    for (const r of ["1d", "x"]) expect(flowRange(["--range", r])).toBeNull();
    expect(flowRange(["--range"])).toBeNull();
  });

  it("exits 1 with the usage for a bad range", async () => {
    const r = await run(["--flow", "--range", "5d"], await codeRoot());
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toContain("--flow");
    expect(r.err.join("\n")).toContain("--range");
  });

  it("prints the flow text and, with --json, the handler's whole answer with 2-space indent", async () => {
    const root = await codeRoot();
    const text = await run(["--flow"], root);
    expect(text.code).toBe(0);
    expect(text.out.join("\n")).toContain("Lead time:");
    const json = await run(["--flow", "--json", "--range", "24h"], root);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out[0]!) as Record<string, unknown>;
    expect(JSON.stringify(parsed, null, 2)).toBe(json.out[0]);
    for (const key of ["as_of", "flow", "capacity", "run_waits", "failures", "files", "merges"]) expect(parsed).toHaveProperty(key);
  });

  it("leaves the plain stats output as it was and lists the flags in the usage", async () => {
    const r = await run([], await codeRoot());
    expect(r.code).toBe(0);
    expect(r.out.join("\n")).not.toContain("Lead time:");
    expect(statsCommand.usage).toContain("--flow");
    expect(statsCommand.usage).toContain("--range");
  });

  it("calls the efficiency handler, passes titles through the Withholder and never migrates", () => {
    expect(SOURCE).toContain("ui/efficiency.js");
    expect(SOURCE).toContain("Withholder");
    expect(SOURCE).toContain("buildStatsStore");
    expect(SOURCE).not.toMatch(/\.migrate\(|\.build\(|readEfficiency/);
  });
});
