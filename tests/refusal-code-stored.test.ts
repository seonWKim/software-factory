// Stored dashboard replies keep the refusal code (design 04-app-requests): the migration adds a nullable TEXT
// `refusal_code` to `inbound_commands` once; the reply write stores the code and the reads return it.

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import REFUSAL_CODE from "../src/inbound/migrations/20261214T1000-inbound-refusal-code.migration.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import { type MigrationDb, applyMigrations, discoverMigrations } from "../src/state/index.js";
import type { UserId, WorkItemId } from "../src/shared/types.js";
import { newStore } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

const ID = "20261214T1000-inbound-refusal-code";
const at = "2026-12-14T00:00:00.000Z";
const cols = (db: DatabaseSync) => (db.prepare("PRAGMA table_info(inbound_commands)").all() as { name: string; type: string; notnull: number }[]);

describe("migration inbound-refusal-code", () => {
  it("adds refusal_code once as nullable TEXT, old rows keep NULL, and a rerun changes nothing", async () => {
    const path = join(tempDir("sf-refusal-code-"), "factory.db");
    const driver = new SqliteDriver(path, { baselineOnly: true });
    await driver.migrate();
    const db: MigrationDb = { dialect: "sqlite", all: (sql, p) => driver.all(sql, p), run: (sql, p) => driver.run(sql, p) };
    const all = await discoverMigrations();
    expect(all.map((m) => m.id)).toContain(ID);
    await applyMigrations(db, { backupDir: null, now: () => at, migrations: all.filter((m) => m.id < ID) });
    expect(cols(new DatabaseSync(path)).map((c) => c.name)).not.toContain("refusal_code");
    await driver.run(
      "INSERT INTO inbound_commands (id, origin, command_key, actor, command, args, created_at, mirror) VALUES ('cmd_old', 'app', 'app:old', 'local:owner', 'approve', '{}', ?, 0)",
      [at],
    );
    await applyMigrations(db, { backupDir: null, now: () => at, migrations: all.filter((m) => m.id === ID) });
    await REFUSAL_CODE.up(db);
    await driver.close();
    const sqlite = new DatabaseSync(path);
    expect(cols(sqlite).filter((c) => c.name === "refusal_code")).toEqual([expect.objectContaining({ name: "refusal_code", type: "TEXT", notnull: 0 })]);
    expect(sqlite.prepare("SELECT refusal_code FROM inbound_commands WHERE id = 'cmd_old'").get()).toEqual({ refusal_code: null });
  });
});

describe("a stored dashboard reply's refusal code", () => {
  it("is stored with the refusal and read back; NULL without a code or without a refusal", async () => {
    const { store } = await newStore();
    const rec = async (key: string) => (await store.recordAppCommandRequest({ key, actor: "local:owner" as UserId, command: "approve", args: { work_item_id: "wi_x" } })).request;
    const a = await rec("app:a");
    const b = await rec("app:b");
    const c = await rec("app:c");
    expect(await store.markAppCommandRequest(a.seq, "refused", "no_files")).toBe(true);
    await store.markAppCommandRequest(b.seq, "refused");
    await store.markAppCommandRequest(c.seq, null);
    expect((await store.getAppCommandRequest(a.seq))?.refusal_code).toBe("no_files");
    expect((await store.getAppCommandRequest("app:b"))?.refusal_code).toBeNull();
    expect((await store.getAppCommandRequest(c.seq))?.refusal_code).toBeNull();
    expect((await store.listAppCommandRequestsForItem("wi_x" as WorkItemId, 10)).map((r) => r.refusal_code)).toEqual(["no_files", null, null]);
  });
});
