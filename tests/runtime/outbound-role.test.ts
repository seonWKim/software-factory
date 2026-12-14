// The outbound role (RFC 0015 §8): outbound's bus, sender, aggregator and loop, apart from the controller role. Each
// role's dispatch check covers the components it consumes; stopping outbound's signal stops only outbound, and the
// intents queued meanwhile go out once it runs again.

import { describe, expect, it } from "vitest";
import { CONTROLLER } from "../../src/controller/index.js";
import { INBOUND } from "../../src/inbound/index.js";
import { OUTBOUND } from "../../src/outbound/index.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { ControllerRole, checkDispatch } from "../../src/runtime/roles/controller-role.js";
import { Registry, loadRegistry } from "../../src/runtime/registry/registry.js";
import { defineHandler } from "../../src/shared/handler.js";
import { defineTopic } from "../../src/shared/topic.js";
import { CODE_ROOT } from "../../src/state/index.js";
import { FakeAuth } from "../helpers/fakes/runner.js";
import { FakeSource } from "../helpers/fakes/source.js";
import { alice, cleanScanner, config, silent, slackRef, waitFor } from "../helpers/fakes/config.js";
import { newStore } from "../helpers/store.js";

const CONTROLLER_ROLE = [INBOUND, CONTROLLER];
const OUTBOUND_ROLE = [OUTBOUND];

const events = { file: "controller/topics/e.topic.ts", descriptor: defineTopic({ name: "x.events", owner: "controller", messages: { Happened: "event" }, consumption: "partitioned", retentionDays: 1 }) };
const commands = { file: "outbound/topics/c.topic.ts", descriptor: defineTopic({ name: "x.commands", owner: "outbound", messages: { Do: "command" }, consumption: "partitioned", retentionDays: 1 }) };
const handler = (component: string, name = "h", accepts = ["Happened"]) =>
  ({ file: `${component}/handlers/${name}/${name}.handler.ts`, descriptor: defineHandler({ name, accepts, handle: async () => {} }) });

describe("each role's dispatch check", () => {
  it("covers only the components the role consumes: another role's handler passes, a handler no role consumes fails every role", () => {
    for (const component of [INBOUND, CONTROLLER, OUTBOUND]) {
      const r = new Registry([handler(component)], [events]);
      expect(checkDispatch(r, CONTROLLER_ROLE)).toBe(r);
      expect(checkDispatch(r, OUTBOUND_ROLE)).toBe(r);
      expect(checkDispatch(r)).toBe(r);
    }
    const orphan = new Registry([handler("worker")], [events]);
    for (const consumed of [CONTROLLER_ROLE, OUTBOUND_ROLE, undefined]) {
      expect(() => checkDispatch(orphan, consumed)).toThrow("handler h (worker/handlers/h/h.handler.ts) is in worker, which no role consumes (inbound, controller, outbound)");
    }
  });

  it("refuses a command with no handler in the role whose topic carries it, and in the check of all three", () => {
    const r = new Registry([handler(CONTROLLER)], [events, commands]);
    expect(checkDispatch(r, CONTROLLER_ROLE)).toBe(r);
    expect(() => checkDispatch(r, OUTBOUND_ROLE)).toThrow("command Do has 0 handlers; a command needs exactly one");
    expect(() => checkDispatch(r)).toThrow("command Do has 0 handlers");
  });

  it("refuses a command two roles both handle, in each role's check", () => {
    const r = new Registry([handler(CONTROLLER, "a", ["Do"]), handler(OUTBOUND, "b", ["Do"])], [commands]);
    for (const consumed of [CONTROLLER_ROLE, OUTBOUND_ROLE, undefined]) {
      expect(() => checkDispatch(r, consumed)).toThrow("command Do has 2 handlers; a command needs exactly one");
    }
  });

  it("refuses a type a role's handler accepts that no topic declares, in that role's check only", () => {
    const r = new Registry([handler(OUTBOUND, "h", ["Unknown"])], [events]);
    expect(checkDispatch(r, CONTROLLER_ROLE)).toBe(r);
    expect(() => checkDispatch(r, OUTBOUND_ROLE)).toThrow("message type Unknown is accepted by a handler but declared on no topic");
  });

  it("passes the discovered handlers and topics for each role", async () => {
    const r = await loadRegistry(CODE_ROOT);
    expect(checkDispatch(r, CONTROLLER_ROLE)).toBe(r);
    expect(checkDispatch(r, OUTBOUND_ROLE)).toBe(r);
    expect(checkDispatch(r)).toBe(r);
  });
});

describe("the outbound role on its own signal", () => {
  it("stopped, the controller still consumes commands and decides; started again, outbound delivers what was queued", async () => {
    // Before the real time outbound's loop flushes by, so a batch's flush time has come when outbound runs again.
    const clock = new FakeClock("2026-01-01T09:00:00Z");
    const { store } = await newStore(clock);
    const slack = new FakeSource("slack_thread");
    // Inbound polls in real time: short intervals keep the test short.
    const controller = new ControllerRole({
      store, sources: [slack], auth: new FakeAuth(), clock, config: { ...config, tick_ms: 10, poll_interval_ms: 20 }, log: silent, scanner: cleanScanner,
    });
    // Both roles' wiring built (discovery, topic tables) before the loops start, so the waits below time only the loops.
    await controller.tickOutbox();
    const decisions = new AbortController();
    const running = controller.run(decisions.signal);

    const first = new AbortController();
    const outbound = controller.outbound.run(first.signal);
    first.abort();
    await outbound;

    slack.queue.push({ kind: "item_requested", source: slackRef(1), requester: alice, title: "t", body: "b" });
    await waitFor(async () => (await store.getWorkItemBySource("slack_thread", slackRef(1).id)) !== null, "the item taken in while outbound is stopped");
    const id = (await store.getWorkItemBySource("slack_thread", slackRef(1).id))!.id;
    // A command on the item: the controller decides a reply, which waits for outbound.
    slack.queue.push({ kind: "help_requested", source: slackRef(1), comment_id: "1", requester: alice });
    // The units' steps (the outbox step's announce among them) tick on the injected clock: the reply is decided,
    // then announced to outbound's topic, where it waits.
    const requested = async () => (await store.listTableRows({ table: "outbound_requests", limit: 10 }))!.rows.length > 0;
    await waitFor(async () => (clock.advance(config.tick_ms), (await store.listDeliveries(id)).length > 0 && (await requested())), "a reply announced to outbound");
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(slack.comments).toEqual([]);
    expect((await store.listDeliveries(id)).every((d) => d.delivered_at === null)).toBe(true);

    const again = new AbortController();
    const restarted = controller.outbound.run(again.signal);
    await waitFor(() => slack.comments.length > 0, "the queued reply delivered once outbound runs again");
    expect(slack.comments[0]!.source).toEqual(slackRef(1));

    again.abort();
    decisions.abort();
    await Promise.all([restarted, running]);
  }, 60_000);
});
