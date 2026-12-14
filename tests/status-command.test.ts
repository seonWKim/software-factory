import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Loaded } from "../src/load-config.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { loadCommands } from "../src/cli/index.js";
import { ownerLine, statusLines } from "../src/cli/handlers/status/lines.js";
import { REASON_WORDS } from "../src/shared/reason-words.js";
import type { Timestamp } from "../src/shared/types.js";
import { issue, newStore, system } from "./helpers/store.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import type { MigrationDb } from "../src/state/migrate/migration.js";
import { pendingContracts } from "../src/state/migrate/runner.js";
import { systemActions } from "../src/ui/system-actions.js";
import { tempDir } from "./helpers/temp-dir.js";
import { buildCliWiring } from "../src/cli-wiring.js";

// The store the mocked `build` hands the status command; set by each test.
let current: { store: FactoryStore; clock: FakeClock; migrate?: { stateDir: string } };
vi.mock("../src/compose.js", async (orig) => {
  const real = await orig<typeof import("../src/compose.js")>();
  class FakePlugins { scanner = async () => cleanScanner; }
  return {
    ...real,
    Plugins: FakePlugins,
    build: async (loaded: Loaded) => ({ store: current.store, clock: current.clock, loaded, secrets: {}, migrate: current.migrate, close: async () => {} }),
  };
});

const row = (id: string, title: string, label: string, reason: string | null, reason_code = "spec_pending", params: Record<string, string | number> = {}) =>
  ({ item: { id, title, blocked_reason: reason }, label, why: { reason_code, params } }) as unknown as Parameters<typeof statusLines>[0][number];

const NOTHING = { count: 0, actions: [] };

describe("factory status lines", () => {
  it("prints one line per item: short id, title, state words, and the blocked reason in the dashboard's words", () => {
    const lines = statusLines([row("wi_c86970ff1234", "Add dark mode", "Needs you", "spec_pending"), row("wi_0123abcd9999", "Fix login", "Running", null)], NOTHING);
    expect(lines.slice(0, 2)).toEqual(["c86970ff  Add dark mode  Needs you: Waiting for a person to approve the plan", "0123abcd  Fix login  Running"]);
    for (const l of lines) expect(l).not.toContain("wi_");
  });

  it("words a failed step from its values, never from the stored code", () => {
    const [line] = statusLines([row("wi_c86970ff1234", "X", "Needs you", "run_failed:implement:checks_failed", "failed_implement", { failure: "Its checks failed." })], NOTHING);
    expect(line).toBe("c86970ff  X  Needs you: Building failed. Its checks failed. Decide what happens next");
    expect(line).not.toMatch(/[a-z]+_[a-z]+/);
  });

  it("says so when there is no item, and still ends with the owner line", () => {
    expect(statusLines([], NOTHING)).toEqual(["no work items", "Nothing needs you"]);
  });

  it("the owner line names the system actions and counts the items waiting", () => {
    expect(ownerLine({ count: 1, actions: ["Add a model credential"] })).toBe("Needs you (1): Add a model credential");
    expect(ownerLine({ count: 3, actions: ["Add a model credential"] })).toBe("Needs you (3): Add a model credential, 2 work items");
    expect(ownerLine(NOTHING)).toBe("Nothing needs you");
  });

  it("has a sentence for every reason code, with no underscore", () => {
    for (const [code, text] of Object.entries(REASON_WORDS)) expect(text, code).not.toMatch(/[a-z]+_[a-z]+/);
  });
});

describe("factory status command", () => {
  afterEach(() => vi.restoreAllMocks());

  async function run(...args: string[]): Promise<string[]> {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void out.push(l));
    vi.spyOn(console, "table").mockImplementation(() => {});
    const loaded = { root: "/x", stateDir: "/x", file: {}, config: { repo: { owner: "o", name: "r" }, local_only: true, settings: { defaults: {}, projects: {} } } } as unknown as Loaded;
    const cmd = (await loadCommands()).get("status")!;
    expect(await cmd.run(args, { name: "status", usage: "", wiring: buildCliWiring(), load: async () => loaded })).toBe(0);
    return out;
  }

  async function setup() {
    current = await newStore();
    for (const n of [1, 2]) await current.store.createWorkItem(issue(n), system, { enqueue: { kind: "triage", idempotency_key: `t${n}` } });
  }

  it("ends with the dashboard's Needs-you line while the model credential is missing", async () => {
    await setup();
    await current.store.pauseClaims("9999-12-31T23:59:59.999Z" as Timestamp, "model_credential");
    const out = await run();
    expect(out.at(-1)).toBe("Needs you (1): Add a model credential");
    expect(out.slice(0, -1).filter((l) => /^[0-9a-f]{8} /.test(l)).length).toBeGreaterThan(0);
    expect(out.join("\n")).not.toMatch(/[a-z]+_[a-z]+/);
  });

  it("shows every pending contract migration as one row that says how many it covers, as the dashboard does", async () => {
    const stateDir = tempDir("sf-status-contract-");
    mkdirSync(join(stateDir, "db"), { recursive: true });
    const clock = new FakeClock("2026-12-07T00:00:00.000Z");
    const store = new SqlFactoryStore(new SqliteDriver(join(stateDir, "db", "factory.db")), clock);
    await store.migrate();
    current = { store, clock, migrate: { stateDir } };
    const contractRows = async () =>
      (await systemActions({ store, factory: null, deps: { migrate: { stateDir } as never }, now: clock.now(), dashboardRev: null })).filter((a) => a.code === "contract_pending");
    const pending = await pendingContracts(store.db as unknown as MigrationDb);
    expect(pending.length).toBeGreaterThan(1);

    const several = `Delete old database tables from ${pending.length} migrations. Tables with rows are archived first.`;
    const rows = await contractRows();
    expect(rows.map((r) => r.text)).toEqual([several]);
    expect(rows[0]!.contracts!.map((c) => c.id)).toEqual(pending.map((c) => c.id));
    expect((await run()).at(-1)).toBe(`Needs you (1): ${several}`);

    // All but one answered: the sentence has no count.
    for (const c of pending.slice(1)) await store.db.run("INSERT INTO runtime_contract_rejections (contract_id, rejected_at) VALUES (?, ?)", [c.id, clock.now().toISOString()]);
    const one = "Delete old database tables. Tables with rows are archived first.";
    expect((await contractRows()).map((r) => r.text)).toEqual([one]);
    expect((await run()).at(-1)).toBe(`Needs you (1): ${one}`);
  });

  it("ends with `Nothing needs you` when nothing waits on the owner", async () => {
    await setup();
    expect((await run()).at(-1)).toBe("Nothing needs you");
  });

  it("--json and --raw print no owner line", async () => {
    await setup();
    const json = (await run("--json")).join("\n");
    expect(JSON.parse(json)).toHaveLength(2);
    expect(json).not.toContain("Needs you");
    expect(await run("--raw")).toEqual([]);
  });
});
