import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACTIVITY_DEFAULTS, DEFAULT_SKIP_HOSTS_FILE, activityConfig } from "../src/activity/config.js";
import { tokenHash } from "../src/identity/passport/token.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import migration from "../src/state/migrations/20261204T1100-state-activity-sources.migration.js";
import { MIGRATIONS_TABLE, type MigrationDb, type SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// Activity sources (design 08-activity, phase 1 of 3 of local-task-tk_eae21a62-phase-2): one
// controller_activity_sources row per paired source, keeping only the hash of its pairing token; and the default skip
// list of mail and bank hosts.

const ID = "20261204T1100-state-activity-sources";
const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

describe(ID, () => {
  it("creates the table with its columns, records the migration, and a migrated store lists no sources", async () => {
    const { store } = await newStore();
    const cols = (await store.db.all("SELECT name FROM pragma_table_info('controller_activity_sources')")).map((r) => r.name);
    expect(cols).toEqual(expect.arrayContaining(["source", "token_hash", "enabled", "paired_at", "last_event_at"]));
    expect(await store.db.all(`SELECT id FROM ${MIGRATIONS_TABLE} WHERE id = ?`, [ID])).toEqual([{ id: ID }]);
    expect(migration).toMatchObject({ change: "additive" });
    expect(await store.listActivitySources()).toEqual([]);
  });

  it("is additive: a rerun keeps every source and every stored event", async () => {
    const { store, clock } = await newStore();
    await store.addActivityEvents([{ source: "fake", host: "a.com", url: "", title: "", at: clock.now().toISOString() as never }]);
    await store.pairActivitySource("fake", tokenHash("t1"));
    const sources = await store.db.all("SELECT * FROM controller_activity_sources");
    const events = await store.db.all("SELECT * FROM controller_activity_events");
    await migration.up(mdb(store.db));
    expect(await store.db.all("SELECT * FROM controller_activity_sources")).toEqual(sources);
    expect(await store.db.all("SELECT * FROM controller_activity_events")).toEqual(events);
  });
});

describe("activity sources in the store", () => {
  it("pairs a source as enabled at the store's time, keeping only the token hash", async () => {
    const { store } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
    const paired = await store.pairActivitySource("browser", tokenHash("secret-token"));
    expect(paired).toEqual({ source: "browser", enabled: true, paired_at: "2026-12-04T10:00:00.000Z", last_event_at: null });
    expect(await store.listActivitySources()).toEqual([paired]);
    const rows = await store.db.all("SELECT * FROM controller_activity_sources");
    expect(rows).toEqual([expect.objectContaining({ source: "browser", token_hash: tokenHash("secret-token") })]);
    expect(JSON.stringify(rows)).not.toContain("secret-token");
  });

  it("finds an enabled source by its token hash, and a second pairing replaces the hash", async () => {
    const { store, clock } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
    await store.pairActivitySource("browser", tokenHash("old"));
    expect(await store.findActivitySourceByTokenHash(tokenHash("old"))).toMatchObject({ source: "browser", enabled: true });
    expect(await store.findActivitySourceByTokenHash(tokenHash("other"))).toBeNull();

    clock.advance(60_000);
    const again = await store.pairActivitySource("browser", tokenHash("new"));
    expect(again).toMatchObject({ source: "browser", enabled: true, paired_at: "2026-12-04T10:01:00.000Z" });
    expect(await store.findActivitySourceByTokenHash(tokenHash("old"))).toBeNull();
    expect(await store.findActivitySourceByTokenHash(tokenHash("new"))).toMatchObject({ source: "browser" });
    expect((await store.listActivitySources()).filter((s) => s.source === "browser")).toHaveLength(1);
  });

  it("a disabled source is still found by its token hash, as disabled; pairing again enables it", async () => {
    const { store } = await newStore();
    await store.pairActivitySource("browser", tokenHash("t"));
    expect(await store.setActivitySourceEnabled("browser", false)).toBe(true);
    expect(await store.findActivitySourceByTokenHash(tokenHash("t"))).toMatchObject({ source: "browser", enabled: false });
    expect(await store.listActivitySources()).toEqual([expect.objectContaining({ source: "browser", enabled: false })]);
    expect(await store.setActivitySourceEnabled("browser", true)).toBe(true);
    expect(await store.findActivitySourceByTokenHash(tokenHash("t"))).toMatchObject({ source: "browser", enabled: true });
    await store.setActivitySourceEnabled("browser", false);
    await store.pairActivitySource("browser", tokenHash("t2"));
    expect(await store.findActivitySourceByTokenHash(tokenHash("t2"))).toMatchObject({ enabled: true });
    expect(await store.setActivitySourceEnabled("nobody", true)).toBe(false);
  });

  it("marks a source's last event at the store's time, and lists sources by name", async () => {
    const { store, clock } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
    await store.pairActivitySource("phone", tokenHash("p"));
    await store.pairActivitySource("browser", tokenHash("b"));
    clock.advance(5_000);
    expect(await store.markActivitySourceEvent("phone")).toBe(true);
    expect(await store.markActivitySourceEvent("nobody")).toBe(false);
    const listed = await store.listActivitySources();
    const names = listed.map((s) => s.source);
    expect(names.indexOf("browser")).toBeLessThan(names.indexOf("phone"));
    expect(listed.find((s) => s.source === "phone")).toMatchObject({ last_event_at: "2026-12-04T10:00:05.000Z" });
    expect(listed.find((s) => s.source === "browser")).toMatchObject({ last_event_at: null });
  });
});

describe("the default skip list", () => {
  const MAIL_AND_BANKS = [
    "mail.google.com", "outlook.live.com", "outlook.office.com", "mail.yahoo.com", "mail.proton.me", "kbstar.com", "shinhanbank.com",
    "wooribank.com", "hanabank.com", "ibk.co.kr", "nonghyup.com", "kakaobank.com", "tossbank.com",
  ];

  it("ships as defaults/activity-skip-hosts.json at the code root, which loads as the 13 hosts", () => {
    expect(DEFAULT_SKIP_HOSTS_FILE).toBe(fileURLToPath(new URL("../defaults/activity-skip-hosts.json", import.meta.url)));
    expect(JSON.parse(readFileSync(DEFAULT_SKIP_HOSTS_FILE, "utf8"))).toEqual(MAIL_AND_BANKS);
    expect(ACTIVITY_DEFAULTS.skip_hosts).toEqual(MAIL_AND_BANKS);
  });

  it("is the mail and bank hosts, with or without an activity block", () => {
    expect(ACTIVITY_DEFAULTS.skip_hosts).toEqual(MAIL_AND_BANKS);
    expect(activityConfig(undefined).skip_hosts).toEqual(MAIL_AND_BANKS);
    expect(activityConfig({ retention_days: 7 }).skip_hosts).toEqual(MAIL_AND_BANKS);
  });

  it("an explicit empty list turns it off, and an explicit list replaces it", () => {
    expect(activityConfig({ skip_hosts: [] }).skip_hosts).toEqual([]);
    expect(activityConfig({ skip_hosts: ["Bank.com"] }).skip_hosts).toEqual(["bank.com"]);
    expect(activityConfig({}).allow_hosts).toEqual([]);
  });
});
