import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { topicTables } from "../../src/bus/index.js";
import { ACTION_INTENT } from "../../src/outbound/index.js";
import { ManualTickGenerator } from "../../src/shared/ticks/plugins/manual/manual-tick-generator.js";
import type { MigrationDescriptor } from "../../src/state/migrate/migration.js";
import { pipeline } from "../helpers/harness.js";
import { requestThenTick } from "../helpers/request-then-tick.js";

// Design 10-event-outbound: the worker announces a run's push and PR on its own bus (worker_outbox, producer worker)
// and relays it on its own ticks, so the intents reach outbound with no controller step; the controller's outbox
// step is a catch-up that announces only what the worker did not.

type F = Awaited<ReturnType<typeof pipeline>>;

const DELIVERIES = topicTables("deliveries.requests").messages;

interface Requested {
  producer: string;
  type: string;
  intent_ids: string[];
}

/** The push and PR intents' ids (`ACTION_INTENT` + seq). */
async function runIntents(f: F): Promise<string[]> {
  const rows = await f.store.db.all("SELECT seq FROM outbound_actions WHERE action IN ('push', 'pr') ORDER BY seq");
  return rows.map((r) => `${ACTION_INTENT}${Number(r.seq)}`);
}

/** Messages carrying any of `ids`, from a component's outbox (its envelopes) or from the topic table. */
async function outboxRequests(f: F, component: string, ids: readonly string[]): Promise<Requested[]> {
  const rows = await f.store.db.all(`SELECT envelope FROM ${component}_outbox WHERE topic = 'deliveries.requests' ORDER BY seq`);
  return rows
    .map((r) => JSON.parse(String(r.envelope)) as { producer: string; type: string; payload: { intent_ids: string[] } })
    .map((e) => ({ producer: e.producer, type: e.type, intent_ids: e.payload.intent_ids }))
    .filter((m) => m.intent_ids.some((id) => ids.includes(id)));
}

async function topicRequests(f: F, ids: readonly string[]): Promise<Requested[]> {
  const rows = await f.store.db.all(`SELECT producer, type, payload FROM ${DELIVERIES} ORDER BY seq`);
  return rows
    .map((r) => ({ producer: String(r.producer), type: String(r.type), intent_ids: (JSON.parse(String(r.payload)) as { intent_ids: string[] }).intent_ids }))
    .filter((m) => m.intent_ids.some((id) => ids.includes(id)));
}

/** Submits an item and runs its triage and implement, leaving the implement's result unapplied. */
async function implemented(f: F): Promise<string[]> {
  await f.submit();
  await requestThenTick(f.store, f.clock, () => f.w1.tick()); // triage
  await f.controller.tickRuns();
  await requestThenTick(f.store, f.clock, () => f.w1.tick()); // implement: its push and PR intents recorded
  const ids = await runIntents(f);
  expect(ids.length).toBeGreaterThan(0);
  return ids;
}

describe("the worker announces its runs' intents on its own bus", () => {
  it("a run's push and PR go out as DeliveryRequested from worker_outbox, producer worker, with no controller step", async () => {
    const f = await pipeline({ worker_bus: true });
    const ids = await implemented(f);
    const sent = await outboxRequests(f, "worker", ids);
    expect(sent.every((m) => m.type === "DeliveryRequested" && m.producer === "worker")).toBe(true);
    expect(sent.flatMap((m) => m.intent_ids)).toEqual(expect.arrayContaining(ids));
    expect(await outboxRequests(f, "controller", ids)).toEqual([]);
  });

  it("its relay runs on its own tick (scheduleComponent): with the controller stopped the message reaches the deliveries topic", async () => {
    const f = await pipeline({ worker_bus: true });
    const ids = await implemented(f);
    const g = new ManualTickGenerator();
    f.workerBus!.schedule(g);
    expect(g.schedules()).toEqual(expect.arrayContaining(["relay", "prune"]));
    expect(await topicRequests(f, ids)).toEqual([]);
    await g.tick("relay", f.clock.now().toISOString());
    const relayed = await topicRequests(f, ids);
    expect(relayed.every((m) => m.producer === "worker" && m.type === "DeliveryRequested")).toBe(true);
    expect(relayed.flatMap((m) => m.intent_ids)).toEqual(expect.arrayContaining(ids));
  });

  it("a later controller outbox step announces none of those intents again", async () => {
    const f = await pipeline({ worker_bus: true });
    const ids = await implemented(f);
    const requested = async () => f.store.db.all(`SELECT intent_id, commit_id FROM outbound_requests WHERE intent_id IN (${ids.map(() => "?").join(", ")}) ORDER BY intent_id`, ids);
    const before = await requested();
    await f.controller.tickOutbox();
    await f.controller.tickRuns();
    expect(await outboxRequests(f, "controller", ids)).toEqual([]);
    expect((await topicRequests(f, ids)).filter((m) => m.producer !== "worker")).toEqual([]);
    expect(await requested()).toEqual(before);
  });

  it("with no worker bus, the controller's outbox step still announces the intents the worker did not", async () => {
    const f = await pipeline();
    const ids = await implemented(f);
    expect(await outboxRequests(f, "worker", ids)).toEqual([]);
    await f.controller.tickOutbox();
    const sent = await outboxRequests(f, "controller", ids);
    expect(sent.every((m) => m.producer === "controller")).toBe(true);
    expect(sent.flatMap((m) => m.intent_ids)).toEqual(expect.arrayContaining(ids));
  });
});

describe("the worker's outbox and inbox tables", () => {
  it("come from a worker migration that calls ensureComponentTables for component worker", async () => {
    const dir = join(import.meta.dirname, "../../src/worker/migrations");
    const file = readdirSync(dir).find((n) => n.endsWith("-worker-bus-tables.migration.ts"));
    expect(file).toBeDefined();
    expect(readFileSync(join(dir, file!), "utf8")).toMatch(/ensureComponentTables\(db, "worker"\)/);
    const f = await pipeline();
    const tables = async () => (await f.store.db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('worker_outbox', 'worker_inbox') ORDER BY name")).map((r) => String(r.name));
    expect(await tables()).toEqual(["worker_inbox", "worker_outbox"]);
    await f.store.db.run("DROP TABLE worker_outbox");
    await f.store.db.run("DROP TABLE worker_inbox");
    const m = (await import(join(dir, file!))) as { default: MigrationDescriptor };
    await m.default.up({ dialect: "sqlite", run: (sql, p) => f.store.db.run(sql, p), all: (sql, p) => f.store.db.all(sql, p) });
    expect(await tables()).toEqual(["worker_inbox", "worker_outbox"]);
  });
});
