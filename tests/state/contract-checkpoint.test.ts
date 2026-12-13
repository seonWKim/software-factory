import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnerAuth } from "../../src/core/authorize.js";
import type { UserId } from "../../src/shared/types.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { ConsoleLogger } from "../../src/impl/log/console-logger.js";
import { SqlFactoryStore } from "../../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../../src/impl/store/sqlite/sqlite-driver.js";
import type { Clock } from "../../src/interfaces/clock.js";
import { REGISTRY } from "../../src/api/index.js";
import { discoverMigrations } from "../../src/state/index.js";
import { itemCommandSend } from "../../src/ui/commands.js";
import { pendingContracts } from "../../src/state/migrate/runner.js";
import { type UiMigrate, postContract, postContractReject } from "../../src/ui/migrate-api.js";
import type { UiPauses } from "../../src/ui/pause-api.js";
import { needsYouCount } from "../../src/ui/needs-you.js";
import { systemActions } from "../../src/ui/system-actions.js";
import { PROJECT_KEY } from "../helpers/store.js";
import { tempDir } from "../helpers/temp-dir.js";

// The contract checkpoint (design 10-event-driven): one Needs-you row per pending contract migration, answered by
// /approve (migrate.contract: dry run, archive, drop, no drain) or /reject (tables stay, the rejection is stored).

const LEGACY_DROP = "20261109T0900-state-drop-legacy-tables";
const OWNER = "github:42" as UserId;

/** A clock whose sleep returns at once and keeps what it was asked to wait. */
class RecordingClock extends FakeClock {
  readonly slept: number[] = [];
  override sleep(ms: number): Promise<void> {
    this.slept.push(ms);
    return Promise.resolve();
  }
}

async function setup() {
  const stateDir = tempDir("sf-contract-checkpoint-");
  mkdirSync(join(stateDir, "db"), { recursive: true });
  const clock = new RecordingClock("2026-12-07T00:00:00.000Z");
  const driver = new SqliteDriver(join(stateDir, "db", "factory.db"));
  const store = new SqlFactoryStore(driver, clock);
  await store.migrate();
  await store.claimOwner(OWNER);
  const auth = new OwnerAuth(store);
  const log = new ConsoleLogger(clock, "test");
  const pauses = {
    principal: async () => OWNER,
    authorize: (user_id: UserId) => auth.authorize({ user_id }, "approve_spec", { kind: "project", id: PROJECT_KEY }),
    csrfToken: "t", log,
  } as UiPauses;
  const migrate = { stateDir, clock: clock as Clock, runTimeoutMs: 1000, log, running: null } as unknown as UiMigrate;
  const d = { store, migrate, pauses, commands: { actor: OWNER } } as never;
  const legacy = async () => (await store.db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'legacy\\_%' ESCAPE '\\'")).map((r) => String(r.name));
  const rows = () => systemActions({ store, factory: null, deps: { migrate }, now: clock.now(), dashboardRev: null });
  return { stateDir, clock, driver, store, migrate, pauses, d, legacy, rows };
}

afterEach(() => vi.restoreAllMocks());

describe("contract checkpoint: the Needs-you row", () => {
  it("is one row per pending contract: a plain sentence, with the tables, counts, window end and command in `contract`", async () => {
    const s = await setup();
    const rows = (await s.rows()).filter((r) => r.code === "contract_pending");
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const r of rows) {
      for (const re of [/\d{8}T\d{4}-/, /\b[a-z]+_[a-z_]+\b/, /\d{4}-\d{2}-\d{2}/, /\/approve|\/reject|factory migrate/]) expect(r.text).not.toMatch(re);
    }
    const row = rows.find((r) => r.contract?.id === LEGACY_DROP)!;
    const m = (await discoverMigrations()).find((x) => x.id === LEGACY_DROP)!;
    expect(row.contract!.tables.find((t) => t.table === "legacy_claim_locks")).toBeDefined();
    expect(row.contract!.command).toContain("factory migrate --contract");
    const [first] = await s.store.db.all("SELECT substr(max(finished_at), 1, 10) AS day FROM runtime_schema_migrations WHERE id IN (" + m.after!.map(() => "?").join(",") + ")", [...m.after!]);
    const day = String(first!.day);
    const end = new Date(Date.parse(day) + 14 * 86_400_000).toISOString().slice(0, 10);
    expect(row.contract!.window_end).toBe(end);
  });

  it("counts in Needs you only as rows the owner can act on now: each has its buttons, so each counts once", async () => {
    const s = await setup();
    const rows = await s.rows();
    const contracts = rows.filter((r) => r.code === "contract_pending");
    expect(contracts.length).toBeGreaterThanOrEqual(1);
    expect(await needsYouCount(s.store, rows, false)).toBe(rows.length);
    expect(rows.every((r) => r.code === "contract_pending")).toBe(true);
  });

  it("is absent once the contract ran", async () => {
    const s = await setup();
    await postContract(s.migrate, s.pauses, { confirm: true });
    expect((await s.rows()).filter((r) => r.code === "contract_pending")).toEqual([]);
  });
});

describe("contract checkpoint: /approve and /reject", () => {
  it("/approve with no item runs the dry run, archives the tables with rows, drops them, names the approver and drains nothing", async () => {
    const s = await setup();
    expect((await s.legacy()).length).toBeGreaterThan(0);
    const r = await itemCommandSend(s.d, "", { command: "approve" });
    expect(r.status).toBe(202);
    expect((r.value as { outcome: string; applied: string[] }).applied).toContain(LEGACY_DROP);
    expect(await s.legacy()).toEqual([]);
    const backups = join(s.stateDir, "db", "backups");
    const dir = readdirSync(backups).find((f) => f.endsWith(LEGACY_DROP))!;
    const manifest = readdirSync(join(backups, dir)).find((f) => f.includes("manifest"))!;
    expect(readFileSync(join(backups, dir, manifest), "utf8")).toContain(`before migration ${LEGACY_DROP}, approved by ${OWNER}`);
    const [done] = await s.store.db.all("SELECT started_at, finished_at FROM runtime_schema_migrations WHERE id = ?", [LEGACY_DROP]);
    expect(String(done!.finished_at)).toMatch(/^2026-12-07T/);
    // No drain: no supervisor request or status file is written.
    expect(readdirSync(s.stateDir).filter((f) => f.startsWith("supervisor"))).toEqual([]);
    // A rerun changes nothing.
    const again = await postContract(s.migrate, s.pauses, { confirm: true });
    expect((again.value as { applied: string[] }).applied).toEqual([]);
  });

  it("without confirm, or with dry_run, it prints the dry run and changes nothing", async () => {
    const s = await setup();
    const before = await s.legacy();
    for (const body of [{}, { confirm: true, dry_run: true }]) {
      const r = await postContract(s.migrate, s.pauses, body);
      expect(r.status).toBe(200);
      expect((r.value as { dry_run: { lines: string[] } }).dry_run.lines.join("\n")).toContain(`dry run of ${LEGACY_DROP}`);
    }
    expect(await s.legacy()).toEqual(before);
    expect(existsSync(join(s.stateDir, "db", "backups"))).toBe(false);
  });

  it("/reject keeps every table and stops asking", async () => {
    const s = await setup();
    const before = await s.legacy();
    const r = await itemCommandSend(s.d, "", { command: "reject", note: "not yet" });
    expect(r.status).toBe(202);
    expect(r.value).toMatchObject({ outcome: "kept", refusal: null });
    expect(await s.legacy()).toEqual(before);
    expect((await s.rows()).some((x) => x.code === "contract_pending")).toBe(false);
    const stored = (await s.store.db.all("SELECT contract_id FROM runtime_contract_rejections")).map((x) => String(x.contract_id));
    expect(stored).toContain(LEGACY_DROP);
    // A later contract migration has a new id, so it is pending again.
    const later = { id: "29990101T0000-later-contract", change: "contract", tables: ["runtime_contract_rejections"], after: ["20261211T1200-state-contract-answers"], up: async () => {} } as never;
    const db = { dialect: "sqlite" as const, all: s.driver.all.bind(s.driver), run: s.driver.run.bind(s.driver) };
    const pending = await pendingContracts(db as never, [...(await discoverMigrations()), later]);
    expect(pending.map((c) => c.id)).toContain("29990101T0000-later-contract");
    expect(pending.map((c) => c.id)).not.toContain(LEGACY_DROP);
  });

  it("a chat /reject stores the rows, and a second one stores none", async () => {
    const s = await setup();
    const chat = REGISTRY.capabilities.find((x) => x.id === "chat.command")!;
    const r = await chat.run({ d: s.d, now: s.clock.now() }, { item: "", command: "reject", note: "not yet" });
    expect(r).toMatchObject({ seq: 0, command: "reject", outcome: "kept" });
    expect((await s.store.db.all("SELECT contract_id FROM runtime_contract_rejections")).length).toBeGreaterThan(0);
    const again = await postContractReject(s.migrate, s.pauses);
    expect(again.value).toEqual({ rejected: [] });
  });

  it("refuses a reject from anyone but the owner and stores nothing", async () => {
    const s = await setup();
    const r = await postContractReject(s.migrate, { ...s.pauses, principal: async () => null } as UiPauses);
    expect(r.status).toBe(403);
    expect(await s.store.db.all("SELECT contract_id FROM runtime_contract_rejections")).toEqual([]);
  });

  it("a chat /approve that names no item (chat.command, item \"\") reaches migrate.contract and drops the tables", async () => {
    const s = await setup();
    const chat = REGISTRY.capabilities.find((x) => x.id === "chat.command")!;
    const r = await chat.run({ d: s.d, now: s.clock.now() }, { item: "", command: "approve" });
    expect(r).toMatchObject({ seq: 0, command: "approve", outcome: "applied" });
    expect(await s.legacy()).toEqual([]);
  });

  it("refuses anyone but the owner and changes nothing", async () => {
    const s = await setup();
    const before = await s.legacy();
    const r = await postContract(s.migrate, { ...s.pauses, principal: async () => null } as UiPauses, { confirm: true });
    expect(r.status).toBe(403);
    expect(await s.legacy()).toEqual(before);
  });
});

describe("contract checkpoint: a busy database", () => {
  function busy(s: Awaited<ReturnType<typeof setup>>, times: number) {
    let left = times;
    const all = SqliteDriver.prototype.all;
    vi.spyOn(SqliteDriver.prototype, "all").mockImplementation(function (this: SqliteDriver, ...a: Parameters<SqliteDriver["all"]>) {
      if (this !== s.driver && left > 0) {
        left--;
        return Promise.reject(new Error("database is locked"));
      }
      return all.apply(this, a);
    });
    return () => times - left;
  }

  it("is retried, three attempts in all, waiting on the injected clock", async () => {
    const s = await setup();
    const hits = busy(s, 2);
    const r = await postContract(s.migrate, s.pauses, { confirm: true });
    expect(r.status).toBe(200);
    expect(hits()).toBe(2);
    expect(s.clock.slept).toHaveLength(2);
    expect(await s.legacy()).toEqual([]);
  });

  it("gives up after the third attempt and drops nothing", async () => {
    const s = await setup();
    const before = await s.legacy();
    busy(s, 99);
    const r = await postContract(s.migrate, s.pauses, { confirm: true });
    expect(r.status).toBe(500);
    expect(s.clock.slept).toHaveLength(2);
    expect(await s.legacy()).toEqual(before);
  });
});

describe("contract checkpoint: the capability", () => {
  it("migrate.contract is declared as an owner POST, and the CLI's --contract calls it", () => {
    const c = REGISTRY.capabilities.find((x) => x.id === "migrate.contract")!;
    expect(c).toMatchObject({ method: "POST", path: "/api/v1/migrate/contract", permission: "owner" });
    expect(c.description.length).toBeGreaterThan(20);
    expect(readFileSync(join(__dirname, "../../src/cli/handlers/migrate/migrate.command.ts"), "utf8")).toContain('"migrate.contract"');
  });
});
