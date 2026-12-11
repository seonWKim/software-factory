// The `slack` stream source (issue #109), end to end on a fake Slack: Socket Mode envelopes through the real
// listener and inbox into the controller, and the thread replies back out. docs/plugins/source-adapter.md, `slack`.
import { afterEach, describe, expect, it } from "vitest";
import type { WorkItem } from "../src/shared/types.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { ACTION_MAKE_TASK } from "../src/impl/source/slack-format.js";
import { parseSlackSourceId, slackLink } from "../src/impl/source/slack-source.js";
import { triageSpec, waitFor } from "./helpers/fakes/config.js";
import { issue } from "./helpers/store.js";
import { BOT, CHANNEL, OTHER_CHANNEL, TEAM, eventEnvelope, mention, message, press, setup, stopListeners, type F, deliver, untilAdvancing, sourceId, itemOf, finishAll, requested, specPending } from "./helpers/slack.js";

afterEach(stopListeners);

describe("slack source: intake", () => {
  it("a mention of the bot in a listed channel and a press of its button create exactly one work item, keyed slack:<team>:<channel>:<thread ts>", async () => {
    const f = await setup();
    await requested(f, "1800000001.000100", "please add a scope gate");
    const items = await f.store.listWorkItems(10);
    expect(items).toHaveLength(1);
    expect(items[0]!.source).toEqual({
      type: "slack_thread", id: `slack:${TEAM}:${CHANNEL}:1800000001.000100`, link: `https://slack.com/archives/${CHANNEL}/p1800000001000100`,
    });
    expect(items[0]!.title).toBe("please add a scope gate");
    expect(items[0]!.requester_id).toBe("github:1");
    expect(parseSlackSourceId(items[0]!.source.id)).toEqual({ team: TEAM, channel: CHANNEL, thread_ts: "1800000001.000100" });
    // The mention's reply, the press's one line, then the status message.
    expect(f.api.thread("1800000001.000100").map((m) => m.text?.split("\n")[0])).toEqual([
      "I couldn't read that. Make it a task?", "Task created: please add a scope gate", "Status: *triaging*",
    ]);
  });

  it("a top-level mention is marked classify, never offered; only a Make this a task press is marked offered", async () => {
    const f = await setup();
    const me = { team_id: TEAM, user_id: BOT };
    const ts = "1800000001.000300";
    const said = await f.slack.toEvent(eventEnvelope(mention(ts, "please add a scope gate")), me);
    expect(said?.event).toMatchObject({ kind: "item_requested", classify: true });
    expect(said?.event).not.toHaveProperty("offered");
    const pressed = await f.slack.toEvent(press(ts, ACTION_MAKE_TASK, "please add a scope gate", "U0BOB"), me);
    expect(pressed?.event).toEqual({
      kind: "item_requested", source: { type: "slack_thread", id: sourceId(ts), link: slackLink(CHANNEL, ts) }, requester: { provider: "slack", subject: "U0BOB" },
      title: "please add a scope gate", body: "please add a scope gate", offered: true,
    });
  });

  it("a mention inside a thread starts the item from the thread root", async () => {
    const f = await setup();
    await deliver(f, eventEnvelope(mention("1800000002.000200", "can the factory take this?", { thread_ts: "1800000002.000100" })));
    expect((await itemOf(f, "1800000002.000100"))?.source.id).toBe(sourceId("1800000002.000100"));
  });

  it("the message + app_mention pair Slack sends for one mention gets one reply (owner's live test)", async () => {
    const f = await setup();
    const ts = "1794038471.990329";
    await deliver(
      f,
      eventEnvelope(message(ts, `<@${BOT}> small request`), "Ev0CFTHQ6TA5"),
      eventEnvelope(mention(ts, "small request"), "Ev0CFTHQ8WBB"),
    );
    expect(await f.store.listWorkItems(10)).toEqual([]);
    expect(f.api.thread(ts)).toHaveLength(1);
    expect((await f.store.listInboxAfter("slack_thread", 0, 10)).map((r) => r.dedupe_key)).toEqual(["event:Ev0CFTHQ8WBB"]);
  });

  it("a message in a channel not on the list starts nothing, mention or not", async () => {
    const f = await setup();
    await deliver(
      f,
      eventEnvelope(mention("1800000003.000100", "do it", { channel: OTHER_CHANNEL })),
      eventEnvelope(message("1800000003.000200", "hello", { channel: OTHER_CHANNEL })),
    );
    expect(await f.store.listWorkItems(10)).toEqual([]);
    expect(await f.store.listInboxAfter("slack_thread", 0, 10)).toEqual([]);
    expect(f.api.calls).toEqual([]);
  });

  it("ignores top-level messages without a mention, the bot's own messages, other bots and subtype events", async () => {
    const f = await setup();
    await deliver(
      f,
      eventEnvelope(message("1800000004.000100", "just chatting")),
      eventEnvelope(message("1800000004.000200", `<@${BOT}> loop?`, { user: BOT })),
      eventEnvelope(mention("1800000004.000300", "from a bot", { bot_id: "B0OTHER" })),
      eventEnvelope(mention("1800000004.000400", "edited", { subtype: "message_changed" })),
      eventEnvelope(message("1800000004.000500", "joined", { subtype: "channel_join", thread_ts: "1800000004.000100" })),
      { type: "slash_commands", envelope_id: "env-slash", payload: {} },
    );
    expect(await f.store.listWorkItems(10)).toEqual([]);
    expect(await f.store.listInboxAfter("slack_thread", 0, 10)).toEqual([]);
  });

  it("does not store replies in threads that are not work items", async () => {
    const f = await setup();
    await deliver(f, eventEnvelope(message("1800000004.000700", "unrelated reply", { thread_ts: "1800000004.000600" })));
    expect(await f.store.listInboxAfter("slack_thread", 0, 10)).toEqual([]);
  });

  it("stores IDs only: no Slack display or real names in the inbox, the store, the logs or the posts", async () => {
    const f = await setup();
    const ts = "1800000005.000100";
    const profile = { user_profile: { real_name: "Alice Example-Realname", display_name: "alice-display", name: "alice-handle" } };
    await requested(f, ts, "add a gate", profile);
    await finishAll(f, "triage", { spec: triageSpec });
    await deliver(f, press(ts, "sf_cmd:approve", "/approve"));
    const item = (await itemOf(f, ts))!;
    const everything = JSON.stringify([
      await f.store.listInboxAfter("slack_thread", 0, 50),
      item,
      await f.store.listStateChanges(item.id),
      await f.store.listRuns(item.id),
      f.log.lines,
      f.api.messages,
    ]);
    for (const name of ["Alice Example-Realname", "alice-display", "alice-handle", "display-name-never-read", "channel-name-never-read"]) {
      expect(everything).not.toContain(name);
    }
    expect(everything).toContain("U0ALICE");
  });
});

describe("slack source: ack after store, replay", () => {
  it("acks an envelope only after its inbox write commits; a failed write leaves it unacked", async () => {
    let fail = true;
    let f: F | null = null;
    const storedAtAck: boolean[] = [];
    f = await setup({
      store: (s) =>
        new Proxy(s, {
          get(target, prop, receiver) {
            if (prop === "appendInbox") {
              return async (...args: Parameters<FactoryStore["appendInbox"]>) => {
                if (fail) throw new Error("store down");
                return target.appendInbox(...args);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        }),
    });
    const env = eventEnvelope(mention("1800000006.000100", "do it"));
    const g = f;
    g.socket.push(env);
    await waitFor(() => g.log.lines.some((l) => l.msg.startsWith("stream disconnected")), "failed write");
    expect(g.socket.acks).toEqual([]);
    expect(await g.store.listInboxAfter("slack_thread", 0, 10)).toEqual([]);

    // The listener reconnects after its backoff; Slack sends the envelope again, it is stored, and only then acked.
    fail = false;
    await untilAdvancing(g, () => g.socket.acks.includes(String(env.envelope_id)), "ack after the retry");
    storedAtAck.push((await g.store.listInboxAfter("slack_thread", 0, 10)).length === 1);
    expect(storedAtAck).toEqual([true]);
    expect(g.socket.connections).toBeGreaterThanOrEqual(2);
  });

  it("events replayed after a reconnect create no second item and no second transition (dedupe on the event id)", async () => {
    const f = await setup();
    const ts = "1800000007.000100";
    const item = await specPending(f, ts);
    const changes = (await f.store.listStateChanges(item.id)).length;

    // The approve press is stored as a command row, but its ack is lost with the connection: Slack sends it again.
    const approve = press(ts, "sf_cmd:approve", "/approve");
    f.socket.loseAcks = true;
    f.socket.push(approve);
    await waitFor(async () => (await f.store.listCliCommandsAfter(0, 50)).length === 1, "stored");
    f.socket.loseAcks = false;
    f.socket.drop();
    await untilAdvancing(f, () => f.socket.acks.includes(String(approve.envelope_id)), "redelivered and acked");
    // Slack retries the original mention too, with the same event id.
    const again = eventEnvelope(mention(ts, "please add a scope gate"), String((await f.store.listInboxAfter("slack_thread", 0, 1))[0]!.dedupe_key.slice("event:".length)));
    await deliver(f, again);
    await f.controller.tickIntake();

    expect(await f.store.listWorkItems(10)).toHaveLength(1);
    expect((await f.store.listInboxAfter("slack_thread", 0, 50)).map((r) => r.dedupe_key.split(":")[0])).toEqual(["event", "action"]);
    expect((await f.store.listCliCommandsAfter(0, 50)).map((c) => [c.command, c.actor])).toEqual([["approve", "github:1"]]);
    const after = await f.store.listStateChanges(item.id);
    expect(after.length).toBe(changes + 1);
    expect(after.at(-1)!.reason).not.toBe("intake");
    expect(f.socket.connections).toBeGreaterThanOrEqual(2);
  });
});

/** The item's thread entries that came from Slack people: marker, actor, body. */
const slackEntries = async (f: F, item: WorkItem) =>
  (await f.store.listItemMessages(item.id)).filter((m) => m.marker.startsWith("slack:")).map((m) => [m.marker, m.actor, m.body]);

describe("slack source: people's replies in the item thread (issue #480)", () => {
  it("stores a reply in an item's thread once, keyed by its ts, with the Slack user ID as actor and no outbox row", async () => {
    const f = await setup();
    const ts = "1800000040.000100";
    const item = await specPending(f, ts);
    await deliver(f, eventEnvelope(message("1800000040.000200", "looks good to me", { thread_ts: ts })));
    expect(await slackEntries(f, item)).toEqual([["slack:1800000040.000200", "slack:U0ALICE", "looks good to me"]]);
    expect((await f.store.listDeliveries(item.id)).map((d) => d.marker).filter((m) => m.startsWith("slack:"))).toEqual([]);
    // The request text of the mention that created the item is not an entry.
    expect((await f.store.listItemMessages(item.id)).map((m) => m.body)).not.toContain("please add a scope gate");
  });

  it("the reply sits between the factory messages it followed, in the order Slack sent them", async () => {
    const f = await setup();
    const ts = "1800000041.000100";
    const item = await specPending(f, ts);
    await deliver(f, eventEnvelope(message("1800000041.000200", "one question first", { thread_ts: ts })));
    await f.store.recordItemMessage({ work_item_id: item.id, marker: "<!-- factory:later -->", body: "a later factory message" });
    const markers = (await f.store.listItemMessages(item.id)).map((m) => m.marker);
    const spec = markers.findIndex((m) => m.startsWith("<!-- factory:spec"));
    const reply = markers.indexOf("slack:1800000041.000200");
    const later = markers.indexOf("<!-- factory:later -->");
    expect(spec).toBeGreaterThanOrEqual(0);
    expect(spec < reply && reply < later).toBe(true);
  });

  it("a redelivered envelope or a restarted listener stores no second entry", async () => {
    const f = await setup();
    const ts = "1800000042.000100";
    const item = await specPending(f, ts);
    const reply = eventEnvelope(message("1800000042.000200", "one more thing", { thread_ts: ts }));
    await deliver(f, reply);
    // Slack sends the same event again in a new envelope, before and after the listener restarts.
    await deliver(f, { ...reply, envelope_id: "env-480-again" });
    f.socket.drop();
    await untilAdvancing(f, () => f.socket.connections >= 2, "reconnected");
    await deliver(f, { ...reply, envelope_id: "env-480-restart" });
    expect(await slackEntries(f, item)).toEqual([["slack:1800000042.000200", "slack:U0ALICE", "one more thing"]]);
  });

  it("a command typed in the thread, plain or after a mention, is stored the same way and runs once", async () => {
    const f = await setup();
    const ts = "1800000043.000100";
    const item = await specPending(f, ts);
    const typed = eventEnvelope(mention("1800000043.000200", "/approve", { thread_ts: ts }));
    await deliver(f, typed);
    await deliver(f, { ...typed, envelope_id: "env-480-typed-again" });
    await deliver(f, eventEnvelope(message("1800000043.000300", " /retry", { thread_ts: ts })));
    expect(await slackEntries(f, item)).toEqual([
      ["slack:1800000043.000200", "slack:U0ALICE", "/approve"],
      ["slack:1800000043.000300", "slack:U0ALICE", "/retry"],
    ]);
    expect((await f.store.listCliCommandsAfter(0, 50)).filter((c) => c.command === "approve")).toHaveLength(1);
    expect((await f.store.listStateChanges(item.id)).filter((c) => c.reason === "spec_approved")).toHaveLength(1);
  });

  it("a mention in an item's thread that is a plain request is stored too", async () => {
    const f = await setup();
    const ts = "1800000044.000100";
    const item = await specPending(f, ts);
    await deliver(f, eventEnvelope(mention("1800000044.000200", "can you also cover tags?", { thread_ts: ts })));
    expect(await slackEntries(f, item)).toEqual([["slack:1800000044.000200", "slack:U0ALICE", "can you also cover tags?"]]);
  });

  it("a reply or a mention in a thread that is not a work item stores no entry anywhere", async () => {
    const f = await setup();
    const other = await specPending(f, "1800000045.000100");
    await deliver(f, eventEnvelope(message("1800000045.000300", "unrelated", { thread_ts: "1800000045.000200" })));
    await deliver(f, eventEnvelope(mention("1800000045.000400", "/approve", { thread_ts: "1800000045.000200" })));
    expect(await slackEntries(f, other)).toEqual([]);
    for (const it of await f.store.listWorkItems(10)) expect(await slackEntries(f, it)).toEqual([]);
  });

  it("stored entries carry no Slack display or real name", async () => {
    const f = await setup();
    const ts = "1800000046.000100";
    const item = await specPending(f, ts);
    const profile = { user_profile: { real_name: "Alice Example-Realname", display_name: "alice-display", name: "alice-handle" } };
    await deliver(f, eventEnvelope(message("1800000046.000200", "fine by me", { thread_ts: ts, ...profile })));
    await deliver(f, eventEnvelope(mention("1800000046.000300", "/approve", { thread_ts: ts, ...profile })));
    const entries = await f.store.listItemMessages(item.id);
    expect(entries.filter((m) => m.marker.startsWith("slack:"))).toHaveLength(2);
    const stored = JSON.stringify(entries);
    for (const name of ["Alice Example-Realname", "alice-display", "alice-handle"]) expect(stored).not.toContain(name);
    expect(stored).toContain("slack:U0ALICE");
  });

  it("a failed thread write leaves the envelope unacked and yields no event; Slack's resend stores it once", async () => {
    let fail = false;
    const f = await setup({
      store: (s) =>
        new Proxy(s, {
          get(target, prop, receiver) {
            if (prop === "recordItemMessage") {
              return async (...args: Parameters<FactoryStore["recordItemMessage"]>) => {
                if (fail && args[0].marker.startsWith("slack:")) throw new Error("store down");
                return target.recordItemMessage(...args);
              };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          },
        }),
    });
    const ts = "1800000047.000100";
    const item = await specPending(f, ts);
    const inbox = (await f.store.listInboxAfter("slack_thread", 0, 100)).length;
    fail = true;
    const reply = eventEnvelope(message("1800000047.000200", "hold on", { thread_ts: ts }));
    f.socket.push(reply);
    await waitFor(() => f.log.lines.some((l) => l.msg.startsWith("stream disconnected")), "failed write");
    expect(f.socket.acks).not.toContain(String(reply.envelope_id));
    expect(await f.store.listInboxAfter("slack_thread", 0, 100)).toHaveLength(inbox);
    expect(await slackEntries(f, item)).toEqual([]);

    // The listener reconnects after its backoff and Slack sends the envelope again.
    fail = false;
    await untilAdvancing(f, () => f.socket.acks.includes(String(reply.envelope_id)), "ack after the retry");
    expect(await slackEntries(f, item)).toEqual([["slack:1800000047.000200", "slack:U0ALICE", "hold on"]]);
  });
});

