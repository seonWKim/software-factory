import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import dayCommand from "../src/cli/handlers/day/day.command.js";
import type { Loaded } from "../src/compose.js";
import type { NewActivityEvent } from "../src/interfaces/factory-store.js";
import { saveProject } from "../src/core/project-labels.js";
import type { Timestamp, UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { loadConfig } from "../src/load-config.js";
import { Plugins } from "../src/plugin-set.js";
import { buildCliWiring } from "../src/cli-wiring.js";
import { tempDir } from "./helpers/temp-dir.js";

// `factory day recent|clear` (design 08-activity): the owner's stored activity events, listed and cleared through the
// declared capabilities day.recent and day.clear only, in process, over a code root with the checked-in config on SQLite.

const REPO_ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;
const SOURCE = join(REPO_ROOT, "src", "cli", "handlers", "day", "day.command.ts");

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A code root with the checked-in config on SQLite and its state dir under it. */
function codeRoot(): string {
  const root = tempDir("sf-day-code-", { real: true });
  for (const p of ["triage", "implement", "review"]) write(join(root, "prompts", `${p}.md`), `${p} base\n`);
  const file = { ...REAL, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), awake: "none" }, repo: { ...(REAL.repo as object), path: root }, state_dir: "state", worktrees_dir: "wt", cli_user: "local:owner@example.com" };
  write(join(root, "factory.config.json"), JSON.stringify(file));
  write(join(root, "secrets", ".env"), "GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n");
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(root, "secrets", ".env"));
  return root;
}

const event = (n: number): NewActivityEvent =>
  ({ source: "browser", host: `h${n}.example.com`, url: `https://h${n}.example.com/`, title: `Page ${n}`, at: new Date(Date.UTC(2026, 11, 4, 8, 0, n)).toISOString() as Timestamp });

/** Opens the configured store, migrated, and runs `fn` with it. */
async function withStore<T>(root: string, fn: (s: Awaited<ReturnType<Plugins["store"]>>) => Promise<T>): Promise<T> {
  mkdirSync(join(root, "state", "db"), { recursive: true });
  const p = new Plugins(await loadConfig(root));
  const store = await p.store(await p.secrets(), new FakeClock());
  try {
    await store.migrate();
    return await fn(store);
  } finally {
    await store.close();
  }
}

/** Runs the command; returns its exit code, its stdout and stderr lines and how many times it loaded the config. */
async function run(args: string[], root: string): Promise<{ code: number; out: string[]; err: string[]; loads: number }> {
  const out: string[] = [];
  const err: string[] = [];
  let loads = 0;
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const load = (): Promise<Loaded> => (loads++, loadConfig(root));
    const code = await dayCommand.run(args, { name: "day", usage: "", wiring: buildCliWiring(), load });
    return { code, out, err, loads };
  } finally {
    vi.mocked(console.log).mockRestore();
    vi.mocked(console.error).mockRestore();
    vi.mocked(console.warn).mockRestore();
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("factory day recent", () => {
  it("lists the stored events newest first, one line each with the time, the host and the title, at most --limit", async () => {
    const root = codeRoot();
    await withStore(root, (s) => s.addActivityEvents([event(1), event(3), event(2)]));
    const all = await run(["recent"], root);
    expect(all.code).toBe(0);
    expect(all.out).toEqual([3, 2, 1].map((n) => `${event(n).at}  h${n}.example.com  Page ${n}`));
    const two = await run(["recent", "--limit", "2"], root);
    expect(two.code).toBe(0);
    expect(two.out).toEqual([3, 2].map((n) => `${event(n).at}  h${n}.example.com  Page ${n}`));
  });

  it("lists at most 100 events by default", async () => {
    const root = codeRoot();
    await withStore(root, (s) => s.addActivityEvents(Array.from({ length: 105 }, (_, n) => event(n))));
    const r = await run(["recent"], root);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(100);
    expect(r.out[0]).toContain("h104.example.com");
  });

  it("says so when no event is stored", async () => {
    const r = await run(["recent"], codeRoot());
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["no activity events stored"]);
  });

  it("prints usage and exits 1 without calling a capability for a bad --limit or any other argument", async () => {
    const root = codeRoot();
    for (const args of [["recent", "--limit", "0"], ["recent", "--limit", "1001"], ["recent", "--limit", "2.5"], ["recent", "--limit", "x"], ["recent", "--limit"], ["recent", "extra"], ["recent", "--limit", "5", "x"], ["clear", "now"], ["nope"], []]) {
      const r = await run(args, root);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err.join("\n")).toContain("usage: npm run factory -- day recent [--limit N]");
      expect(r.loads, args.join(" ")).toBe(0);
    }
    const ok = await run(["recent", "--limit", "1000"], root);
    expect(ok.code).toBe(0);
  });
});

describe("factory day clear", () => {
  it("deletes every stored event and prints how many it deleted", async () => {
    const root = codeRoot();
    await withStore(root, (s) => s.addActivityEvents([event(1), event(2), event(3)]));
    const r = await run(["clear"], root);
    expect(r.code).toBe(0);
    expect(r.out).toEqual(["cleared 3 activity events"]);
    expect(await withStore(root, (s) => s.listActivityEvents(10))).toEqual([]);
  });
});

describe("factory day source", () => {
  const entries = async (root: string) => (await withStore(root, (s) => s.listSettingOverrides()));
  it("sets the integrations entry activity_source for a name, removes it for off, and prints the source now on", async () => {
    const root = codeRoot();
    const repo = (REAL.repo as { owner: string; name: string });
    await withStore(root, async (s) => { // the owner of the configured repo's project, as the CLI identity
      await saveProject(s, repo, { key: "github:github.com:R_kgDOrepo1", label: `github.com/${repo.owner}/${repo.name}` });
      await s.claimOwner("local:owner@example.com" as UserId);
    });
    const on = await run(["source", "chrome"], root);
    expect(on.err).toEqual([]);
    expect(on.code).toBe(0);
    expect(on.out).toEqual(["activity source on: chrome"]);
    expect(JSON.stringify(await entries(root))).toContain("activity_source");
    const off = await run(["source", "off"], root);
    expect(off.code).toBe(0);
    expect(off.out[0]).toMatch(/^activity source on: /);
    expect(JSON.stringify(await entries(root))).not.toContain("activity_source");
  });

  it("prints the capability's 400 naming the available sources for an unknown name, and exits 1", async () => {
    const r = await run(["source", "nope"], codeRoot());
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/No activity source "nope"; available: .*chrome/);
  });

  it("prints usage and exits 1 before any call for a bad argument count", async () => {
    const root = codeRoot();
    for (const args of [["source"], ["source", "a", "b"]]) {
      const r = await run(args, root);
      expect(r.code).toBe(1);
      expect(r.err.join("\n")).toContain("day source <name>|off");
      expect(r.loads).toBe(0);
    }
  });
});

describe("factory day", () => {
  it("is a command named day, whose code calls only day.recent, day.clear and day.select-source through the registry and never the store", async () => {
    const { loadCommands } = await import("../src/cli/index.js");
    expect((await loadCommands()).has("day")).toBe(true);
    const src = readFileSync(SOURCE, "utf8");
    expect([...new Set(src.match(/"[a-z_]+\.[a-z_-]+"/g))].sort()).toEqual(['"day.clear"', '"day.recent"', '"day.select-source"']);
    expect(src).toMatch(/callCapability\(REGISTRY/);
    expect(src).toMatch(/registryWrite\(REGISTRY/);
    expect(src).not.toMatch(/ActivityEvents|withStore|openStore|\.store\b/);
  });
});
