import { afterEach, describe, expect, it } from "vitest";
import type { UserId, WorkItem } from "../src/shared/types.js";
import type { LLMProvider } from "../src/shared/llm-provider.js";
import { HttpSlackApi, SLACK_BOT_TOKEN, type DownloadFn, type FetchFn } from "../src/impl/source/slack-api.js";
import { commandFooter, commandState } from "../src/shared/commands.js";
import { parseTriage } from "../src/shared/outputs.js";
import { autoApprovedFooter, renderSpec, utcMinute } from "../src/shared/spec-comment.js";
import { storedAnswers } from "../src/shared/command-notes.js";
import { META_STATUS, SlackSource, slackLink } from "../src/impl/source/slack-source.js";
import { recordingLog, triageSpec } from "./helpers/fakes/config.js";
import { issue } from "./helpers/store.js";
import { BOT, CHANNEL, FakeSlackApi, PNG, TEAM, eventEnvelope, mention, message, press, slackFile, FAKE_GITHUB_TOKEN, ApproveLLM, setup, stopListeners, type F, deliver, sourceId, itemOf, finishAll, requested, itemThread, specPending, fields, fakeSecret } from "./helpers/slack.js";

afterEach(stopListeners);

describe("slack source: replies, buttons and commands", () => {
  it("posts a spec waiting for approval as the short spec message, with no separate needs-approval status message", async () => {
    const f = await setup();
    const ts = "1800000008.000100";
    const item = await specPending(f, ts);
    const spec = itemThread(f, ts).find((m) => FakeSlackApi.buttons(m).length > 0)!;
    expect(spec.text).toBe("Needs your approval: please add a scope gate");
    expect(FakeSlackApi.buttons(spec)).toEqual(["sf_spec_approve", "sf_spec_reject", "sf_verdict:good", "sf_verdict:bad", "sf_verdict:feedback"]);
    expect(JSON.stringify(spec.blocks)).not.toContain("<!--");
    expect(JSON.stringify(spec.blocks)).not.toContain("Full spec");
    expect((spec.blocks![0] as { accessory: unknown }).accessory).toEqual({ type: "button", text: { type: "plain_text", text: "View" }, action_id: "sf_view", value: item.id });
    // The thread's status message, if any, was posted before (triaging) and edited in place: no second one.
    expect(f.api.thread(ts).filter((m) => m.text?.startsWith("Status:")).length).toBeLessThanOrEqual(1);
    expect(f.api.calls.filter((c) => c.method === "postMessage" && c.text === "Status: *needs approval*")).toEqual([]);
  });

  it("an Approve press moves the item to the same state as a typed /approve", async () => {
    const f = await setup();
    const pressed = await specPending(f, "1800000009.000100");
    const typed = await specPending(f, "1800000009.000200");
    await deliver(f, press("1800000009.000100", "sf_cmd:approve", "/approve"));
    await deliver(f, eventEnvelope(mention("1800000009.000300", "/approve", { thread_ts: "1800000009.000200" })));
    const a = await f.store.getWorkItem(pressed.id);
    const b = await f.store.getWorkItem(typed.id);
    expect(fields(a)).toEqual(fields(b));
    expect(a!.stage).toBe("RUNNING");
    expect((await f.store.listStateChanges(a!.id)).at(-1)!.reason).toBe((await f.store.listStateChanges(b!.id)).at(-1)!.reason);
    expect((await f.store.listRuns(a!.id)).map((r) => r.kind)).toContain("implement");
  });

  it("a typed command in a thread reply works without a mention too", async () => {
    const f = await setup();
    const item = await specPending(f, "1800000010.000100");
    await deliver(f, eventEnvelope(message("1800000010.000200", " /approve ship it", { thread_ts: "1800000010.000100" })));
    expect((await f.store.getWorkItem(item.id))!.stage).toBe("RUNNING");
  });

  it("a press or typed command from a user the factory does not know is refused in the thread, and nothing changes", async () => {
    const f = await setup();
    const ts = "1800000011.000100";
    const item = await specPending(f, ts);
    const before = await f.store.getWorkItem(item.id);
    await deliver(f, press(ts, "sf_cmd:approve", "/approve", "U0STRANGER"));
    await deliver(f, eventEnvelope(mention("1800000011.000200", "/approve", { thread_ts: ts, user: "U0STRANGER" })));
    expect(await f.store.getWorkItem(item.id)).toEqual(before);
    const refusals = f.api.thread(ts).filter((m) => m.text?.includes("not linked to a factory user"));
    expect(refusals).toHaveLength(2);
    expect(await f.store.listCliCommandsAfter(0, 50)).toEqual([]);
  });

  it("an unlinked person's mention gets one reply and no item", async () => {
    const f = await setup();
    const ts = "1800000012.000100";
    await deliver(f, eventEnvelope(mention(ts, "do it", { user: "U0STRANGER" })));
    await deliver(f, eventEnvelope(mention(ts, "do it", { user: "U0STRANGER" })));
    expect(await f.store.listWorkItems(10)).toEqual([]);
    const replies = f.api.thread(ts);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.text).toContain("not taken in as a work item");
  });

  it("a linked account that is not the owner gets the owner reply once per command; nothing changes", async () => {
    const f = await setup();
    const ts = "1800000013.000100";
    const item = await specPending(f, ts);
    const before = await f.store.getWorkItem(item.id);
    await deliver(f, press(ts, "sf_cmd:approve", "/approve", "U0BOB"));
    await deliver(f, eventEnvelope(mention("1800000013.000200", "/approve", { thread_ts: ts, user: "U0BOB" })));
    expect(await f.store.getWorkItem(item.id)).toEqual(before);
    // The same command row the CLI stores, with the linked factory user as actor.
    expect((await f.store.listCliCommandsAfter(0, 50)).map((c) => [c.command, c.actor, c.args])).toEqual([
      ["approve", "github:2", { item: item.id }],
      ["approve", "github:2", { item: item.id }],
    ]);
    const refusal = "only the owner may send this command";
    const replies = f.api.thread(ts).filter((m) => m.text?.includes("was not applied"));
    expect(replies).toHaveLength(2);
    for (const r of replies) expect(r.text).toContain(refusal);
  });

  it("a plain reply gets a proposal with its buttons; nothing changes until a press or the typed command", async () => {
    const f = await setup();
    const ts = "1800000014.000100";
    const item = await specPending(f, ts);
    const before = await f.store.getWorkItem(item.id);
    await deliver(f, eventEnvelope(message("1800000014.000200", "looks good to me", { thread_ts: ts })));
    const proposal = f.api.thread(ts).find((m) => m.text?.startsWith("The factory read one command"))!;
    expect(JSON.stringify(proposal.blocks)).toContain("/approve");
    expect(FakeSlackApi.buttons(proposal)).toEqual(["sf_proposal:0", "sf_proposal_all", "sf_proposal_cancel"]);
    expect(await f.store.getWorkItem(item.id)).toEqual(before);

    await deliver(f, eventEnvelope(mention("1800000014.000300", "/approve", { thread_ts: ts })));
    expect((await f.store.getWorkItem(item.id))!.stage).toBe("RUNNING");
  });

  it("no mention needed in a thread the factory owns: a plain reply gets one proposal and changes no state; elsewhere a reply is not stored and gets no reply", async () => {
    let calls = 0;
    const llm = new ApproveLLM();
    const counting: LLMProvider = { complete: (req) => (calls++, llm.complete(req)) };
    const f = await setup({ llm: counting });
    const ts = "1800000015.000100";
    const item = await specPending(f, ts);
    const before = await f.store.getWorkItem(item.id);
    const startCalls = calls;
    await deliver(f, eventEnvelope(message("1800000015.000200", "fine by me, go ahead", { thread_ts: ts })));
    // Two calls: the classifier, then the interpreter.
    expect(calls).toBe(startCalls + 2);
    expect(f.api.thread(ts).filter((m) => m.text?.startsWith("The factory read one command"))).toHaveLength(1);
    expect(await f.store.getWorkItem(item.id)).toEqual(before);

    // A thread with no work item: no inbox row, no thread entry, no model call, no post.
    const other = "1800000015.000300";
    const inbox = await f.store.listInboxAfter("slack_thread", 0, 100);
    const posted = f.api.calls.length;
    await deliver(f, eventEnvelope(message("1800000015.000400", "fine by me, go ahead", { thread_ts: other })));
    expect(await f.store.listInboxAfter("slack_thread", 0, 100)).toEqual(inbox);
    for (const it of await f.store.listWorkItems(10)) expect((await f.store.listItemMessages(it.id)).map((m) => m.marker)).not.toContain("slack:1800000015.000400");
    expect(calls).toBe(startCalls + 2);
    expect(f.api.calls.length).toBe(posted);
    expect(f.api.thread(other)).toEqual([]);
  });

  it("the thread gets a link to the PR once there is one; PR status goes to the forge", async () => {
    const f = await setup();
    const ts = "1800000015.000100";
    const item = await specPending(f, ts);
    await deliver(f, press(ts, "sf_cmd:approve", "/approve"));
    await finishAll(f, "implement", { pr_number: 42 });
    expect((await f.store.getWorkItem(item.id))!.change_ref).toBe("42");
    const status = f.api.thread(ts).filter((m) => m.text?.startsWith("Status:"));
    expect(status).toHaveLength(1);
    expect(status[0]!.text).toBe("Status: *in review* · <https://github.com/o/r/pull/42|PR #42>");
    expect(f.forge.statusCalls.filter((c) => c.source.id === item.source.id)).toEqual([{ source: item.source, status: "in_review", pr_number: 42 }]);
    expect(f.gh.statusCalls.filter((c) => c.source.id === item.source.id)).toEqual([]);
  });

  it("the PR link is built from the item's change_ref: text PR #<n>, the same URL as before", async () => {
    const f = await setup();
    const ts = "1800000015.000300";
    const item = await specPending(f, ts);
    // An item whose change_ref names PR 57: the link can only come from change_ref.
    const read = f.store.getWorkItemBySource.bind(f.store);
    f.store.getWorkItemBySource = async (type, id) => {
      const it = await read(type, id);
      return it && { ...it, change_ref: "57" };
    };
    await f.slack.setStatus(item.source, "in_review", null);
    const status = f.api.thread(ts).filter((m) => m.text?.startsWith("Status:"));
    expect(status).toHaveLength(1);
    expect(status[0]!.text).toBe("Status: *in review* · <https://github.com/o/r/pull/57|PR #57>");
    // A PR's own status (a non-null change_ref) is the forge's: nothing changes in the thread.
    await f.slack.setStatus(item.source, "done", "57");
    expect(f.api.thread(ts).filter((m) => m.text?.startsWith("Status:")).map((m) => m.text)).toEqual([status[0]!.text]);
  });

  it("posts a marker at most once", async () => {
    const f = await setup();
    const source = { type: "slack_thread" as const, id: sourceId("1800000016.000100"), link: "" };
    const a = await f.slack.postComment(source, "hello", "<!-- m1 -->");
    const b = await f.slack.postComment(source, "hello again", "<!-- m1 -->");
    expect(a).toEqual(b);
    expect(f.api.calls).toHaveLength(1);
    expect(JSON.stringify(f.api.messages)).not.toContain("m1");
  });
});

describe("slack source: buttons after a state change (issue #586)", () => {
  /** Every chat.update with its blocks (the fake keeps only the text). */
  function updates(f: F): { ts: string; text: string; blocks: readonly unknown[] }[] {
    const out: { ts: string; text: string; blocks: readonly unknown[] }[] = [];
    const update = f.api.updateMessage.bind(f.api);
    f.api.updateMessage = async (m) => {
      out.push({ ts: m.ts, text: m.text, blocks: m.blocks ?? [] });
      return update(m);
    };
    return out;
  }
  const buttonsOf = (blocks: readonly unknown[]) => FakeSlackApi.buttons({ blocks } as never);
  const specMessage = (f: F, ts: string) => f.api.thread(ts).find((m) => FakeSlackApi.buttons(m).includes("sf_cmd:approve"))!;

  it("posting an auto-approved spec renders no Approve button, only the buttons of the state after it", async () => {
    const f = await setup();
    const parsed = parseTriage({ ...triageSpec, decisions: ["Fail the job, or only warn?"] });
    if (!parsed.ok) throw new Error(parsed.error);
    const footer = autoApprovedFooter(commandState({ stage: "RUNNING", blocked_on: "none", blocked_reason: null, change_ref: null }), 2, "2026-11-11T10:00:00.000Z");
    const source = { type: "slack_thread" as const, id: sourceId("1800000018.000100"), link: "" };
    await f.slack.postComment(source, renderSpec(parsed.value, 2, {}, footer, { approved: true }), "<!-- factory:spec:r1 -->");
    const [posted] = f.api.thread("1800000018.000100");
    expect(FakeSlackApi.buttons(posted!)).toEqual(["sf_cmd:help", "sf_verdict:good", "sf_verdict:bad", "sf_verdict:feedback"]);
    const text = JSON.stringify(posted!.blocks);
    expect(text).toContain("Approved automatically (auto mode, tier 2) at 2026-11-11 10:00 UTC.");
    expect(text).not.toContain("To answer, reply");
  });

  it("a state change edits each earlier message with buttons once: stale buttons dropped, a Done line added; again, no call", async () => {
    const f = await setup();
    const ts = "1800000019.000100";
    const item = await specPending(f, ts);
    // A factory message with the spec gate's command buttons (its footer), kept on the item's thread and posted.
    const body = `Waiting for the spec.\n\n${commandFooter(commandState(item))}`;
    await f.store.recordItemMessage({ work_item_id: item.id, marker: "<!-- factory:note -->", body });
    await f.slack.postComment(item.source, body, "<!-- factory:note -->");
    const note = specMessage(f, ts);
    const spec = f.api.thread(ts).find((m) => FakeSlackApi.buttons(m).includes("sf_spec_approve"))!;
    const seen = updates(f);
    await deliver(f, eventEnvelope(mention("1800000019.000200", "/approve", { thread_ts: ts })));
    await f.controller.tickCommands();
    await f.controller.tickOutbox();
    expect((await f.store.getWorkItem(item.id))!.stage).toBe("RUNNING");
    const edits = seen.filter((u) => u.ts === note.ts);
    expect(edits).toHaveLength(1);
    expect(buttonsOf(edits[0]!.blocks)).toEqual(["sf_cmd:help"]);
    const text = JSON.stringify(edits[0]!.blocks);
    const approved = (await f.store.listStateChanges(item.id)).find((c) => c.reason === "spec_approved")!;
    expect(text).toContain(`Done: spec approved by ${approved.actor.id} at ${utcMinute(approved.at)}. The item is now implementing.`);
    expect(text).not.toContain("Commands you can reply with now");
    expect(text).toContain("Waiting for the spec.");
    // The spec message keeps its buttons (a press gets the stale reply): never edited.
    expect(seen.filter((u) => u.ts === spec.ts)).toEqual([]);

    // The same update again (a redelivered status, the next state change with the same buttons left): no call.
    await f.slack.setStatus(item.source, "implementing", null);
    await f.slack.setStatus(item.source, "implementing", null);
    expect(seen.filter((u) => u.ts === note.ts)).toHaveLength(1);
  });

  it("a press of a stale Approve says what already happened and when, with the current buttons, and no error wording", async () => {
    const f = await setup();
    const ts = "1800000020.000100";
    const item = await specPending(f, ts);
    await deliver(f, eventEnvelope(mention("1800000020.000200", "/approve", { thread_ts: ts })));
    await f.controller.tickCommands();
    const before = await f.store.getWorkItem(item.id);
    const changes = (await f.store.listStateChanges(item.id)).length;
    const inbox = (await f.store.listInboxAfter("slack_thread", 0, 100)).length;
    const posts = f.api.calls.filter((c) => c.method === "postMessage").length;
    await deliver(f, press(ts, "sf_cmd:approve", "/approve", "U0ALICE", "1800000120.000001"));
    await f.controller.tickCommands();

    const replies = f.api.calls.filter((c) => c.method === "postMessage").slice(posts);
    expect(replies).toHaveLength(1);
    const reply = JSON.stringify(replies[0]!.blocks);
    const approved = (await f.store.listStateChanges(item.id)).find((c) => c.reason === "spec_approved")!;
    expect(reply).toContain(`Done: spec approved by ${approved.actor.id} at ${utcMinute(approved.at)}. The item is now implementing.`);
    expect(reply).not.toMatch(/not applied|refused|error|failed/i);
    // The current buttons: implementing has Help only.
    expect(buttonsOf(replies[0]!.blocks!)).toEqual(["sf_cmd:help"]);
    // Nothing else happened: no state change, no inbox row, no CLI command.
    expect(fields(await f.store.getWorkItem(item.id))).toEqual(fields(before));
    expect(await f.store.listStateChanges(item.id)).toHaveLength(changes);
    expect(await f.store.listInboxAfter("slack_thread", 0, 100)).toHaveLength(inbox);
    // The same press sent again (a new envelope, the same action): no second reply.
    await deliver(f, press(ts, "sf_cmd:approve", "/approve", "U0ALICE", "1800000120.000001"));
    expect(f.api.calls.filter((c) => JSON.stringify(c.blocks ?? []).includes("from an earlier step"))).toHaveLength(1);
  });

  it("a typed /approve on an item that left the spec gate still gets the shared refusal", async () => {
    const f = await setup();
    const ts = "1800000021.000100";
    await specPending(f, ts);
    await deliver(f, eventEnvelope(mention("1800000021.000200", "/approve", { thread_ts: ts })));
    await f.controller.tickCommands();
    await deliver(f, eventEnvelope(mention("1800000021.000300", "/approve", { thread_ts: ts })));
    await f.controller.tickCommands();
    expect(JSON.stringify(f.api.thread(ts).map((m) => m.blocks))).toContain("was not applied");
  });
});

describe("slack source: answers and structured revise (issue #527)", () => {
  const DECISIONS = [
    { question: "Fail the job, or only warn?", reason: "A failing job blocks merges.", options: ["Fail the job", "Only warn"], default: "Fail the job", owner_only: false },
    { question: "Name the step?", reason: "It shows in CI.", options: [], default: "scope", owner_only: false },
  ];
  const ANSWERS = [
    { question: "Fail the job, or only warn?", answer: "Only warn", accepted_default: false },
    { question: "Name the step?", answer: "scope", accepted_default: true },
  ];
  const approval = async (f: F, it: WorkItem) => (await f.store.listStateChanges(it.id)).find((c) => c.reason === "spec_approved");

  it("a thread /approve with N: lines stores the same answers as the dashboard approve, as the linked user's ID", async () => {
    const f = await setup();
    const thread = await specPending(f, "1800000050.000100", { ...triageSpec, decisions: DECISIONS });
    const app = await specPending(f, "1800000050.000200", { ...triageSpec, decisions: DECISIONS });
    await deliver(f, eventEnvelope(mention("1800000050.000300", "/approve\n1: Only warn\nkeep it small", { thread_ts: "1800000050.000100" })));
    await f.store.recordAppCommandRequest({ key: "app-1", actor: "github:1" as UserId, command: "approve", args: { work_item_id: app.id, note: "1: Only warn\nkeep it small" } });
    await f.controller.tickCommands();

    const byThread = (await approval(f, thread))!;
    const byApp = (await approval(f, app))!;
    expect(storedAnswers(byThread.detail)).toEqual(ANSWERS);
    expect(storedAnswers(byApp.detail)).toEqual(storedAnswers(byThread.detail));
    expect(byThread.detail?.note).toBe("keep it small");
    expect(byThread.actor).toEqual({ kind: "user", id: "github:1" });
  });

  it("a thread /revise with ### <Section> lines is stored with its text unchanged; one with no heading too", async () => {
    const f = await setup();
    const structured = "### Problem\nSay why the gate is slow.\n\n### Done when\nAdd a timing test.";
    for (const [n, text] of [[1, structured], [2, "keep the existing CLI flag"]] as const) {
      const ts = `180000005${n}.000100`;
      const item = await specPending(f, ts);
      await deliver(f, eventEnvelope(mention(`180000005${n}.000200`, `/revise ${text}`, { thread_ts: ts })));
      expect(await f.store.getWorkItem(item.id), `revise ${n}`).toMatchObject({ stage: "NEW", spec_feedback: text });
      const change = (await f.store.listStateChanges(item.id)).find((c) => c.reason === "spec_revision_requested");
      expect(change?.actor).toEqual({ kind: "user", id: "github:1" });
    }
  });

  it("a non-owner's thread /approve or /revise is refused by the owner check, and nothing changes", async () => {
    const f = await setup();
    const ts = "1800000053.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: DECISIONS });
    const before = await f.store.getWorkItem(item.id);
    await deliver(f, eventEnvelope(mention("1800000053.000200", "/approve\n1: Only warn", { thread_ts: ts, user: "U0BOB" })));
    await deliver(f, eventEnvelope(mention("1800000053.000300", "/revise ### Problem\nnarrower", { thread_ts: ts, user: "U0BOB" })));
    expect(await f.store.getWorkItem(item.id)).toEqual(before);
    const replies = f.api.thread(ts).filter((m) => m.text?.includes("was not applied"));
    expect(replies).toHaveLength(2);
    for (const r of replies) expect(r.text).toContain("only the owner may send this command");
  });
});

describe("slack source: egress", () => {
  it("scans every message before it is posted; a planted secret is not posted, only a withheld notice, never retried", async () => {
    const f = await setup();
    const source = { type: "slack_thread" as const, id: sourceId("1800000017.000100"), link: "" };
    const body = `Here it is: ${FAKE_GITHUB_TOKEN}\n\nCommands you can reply with now:\n- \`/approve [notes]\`: Approve.`;
    await f.slack.postComment(source, body, "<!-- leak -->");
    await f.slack.postComment(source, body, "<!-- leak -->");
    await f.slack.postComment(source, body.split(":").join(" :"), "<!-- leak -->");
    expect(f.api.calls).toHaveLength(1);
    expect(f.api.calls[0]!.text).toBe("A factory message for this thread was withheld by the leak scanner (known_secret). It is not posted in any form.");
    expect(f.api.messages[0]!.blocks).toHaveLength(1);
    expect(f.log.lines.find((l) => l.msg.includes("withheld"))?.fields).toMatchObject({ rules: "known_secret" });
  });

  it("the GitHub token planted in spec text never reaches Slack posts, events, logs or the store", async () => {
    const f = await setup();
    const ts = "1800000018.000100";
    await requested(f, ts, "add a gate");
    await finishAll(f, "triage", { spec: { ...triageSpec, problem: `Use ${FAKE_GITHUB_TOKEN} to push`, scope: `token ${FAKE_GITHUB_TOKEN}` } });
    const item = (await itemOf(f, ts))!;
    const slackOut = JSON.stringify([f.api.messages, f.api.calls]);
    expect(slackOut).not.toContain(FAKE_GITHUB_TOKEN);
    expect(JSON.stringify(await f.store.listInboxAfter("slack_thread", 0, 50))).not.toContain(FAKE_GITHUB_TOKEN);
    expect(JSON.stringify(f.log.lines)).not.toContain(FAKE_GITHUB_TOKEN);
    // The spec itself is in the store here only because the test skips the worker, whose G5 scan of the run
    // outcome would have stopped it; the Slack source adds nothing: no inbox row, no log line carries it.
    void item;
    expect(f.api.thread(ts).some((m) => m.text?.includes("withheld by the leak scanner"))).toBe(true);
  });
});

describe("slack source: store records before thread reads (issue #484)", () => {
  const statusOf = (f: F, ts: string) => f.api.thread(ts).filter((m) => m.text?.startsWith("Status:"));
  const STATUS_MARKER = "slack:status";

  it("a second status edits the first in place with no thread read; only the first status reads the thread", async () => {
    const f = await setup();
    const ts = "1800000040.000100";
    const source = { type: "slack_thread" as const, id: sourceId(ts), link: "" };
    await f.slack.setStatus(source, "triaging", null);
    const reads = f.api.threadReplyCalls;
    await f.slack.setStatus(source, "implementing", null);
    expect(f.api.threadReplyCalls).toBe(reads);
    expect(reads).toBe(1);
    expect(f.api.calls.map((c) => c.method)).toEqual(["postMessage", "updateMessage"]);
    const status = statusOf(f, ts);
    expect(status.map((m) => m.text)).toEqual(["Status: *implementing*"]);
    expect(await f.store.getPostedComment(source.id, STATUS_MARKER, "")).toMatchObject({
      comment_id: status[0]!.ts, url: slackLink(CHANNEL, status[0]!.ts, ts),
    });
  });

  it("a deleted status message (message_not_found) is replaced by a new one, recorded, and later edits go to it", async () => {
    const f = await setup();
    const ts = "1800000041.000100";
    const source = { type: "slack_thread" as const, id: sourceId(ts), link: "" };
    await f.slack.setStatus(source, "triaging", null);
    const first = statusOf(f, ts)[0]!.ts;
    f.api.messages = f.api.messages.filter((m) => m.ts !== first);
    await f.slack.setStatus(source, "implementing", null);
    const after = statusOf(f, ts);
    expect(after.map((m) => m.text)).toEqual(["Status: *implementing*"]);
    expect(after[0]!.ts).not.toBe(first);
    expect(await f.store.getPostedComment(source.id, `slack:status:after:${first}`, "")).toMatchObject({ comment_id: after[0]!.ts });
    const calls = f.api.calls.length;
    await f.slack.setStatus(source, "in_review", null);
    expect(f.api.calls.slice(calls).map((c) => c.method)).toEqual(["updateMessage"]);
    expect(statusOf(f, ts).map((m) => [m.ts, m.text])).toEqual([[after[0]!.ts, "Status: *in review*"]]);
    expect(f.api.threadReplyCalls).toBe(1);
  });

  it("a status posted before the records is found by one thread read, recorded, and later updates read nothing", async () => {
    const f = await setup();
    const ts = "1800000042.000100";
    const source = { type: "slack_thread" as const, id: sourceId(ts), link: "" };
    const { ts: old } = await f.api.postMessage({
      channel: CHANNEL, thread_ts: ts, text: "Status: *triaging*", metadata: { event_type: META_STATUS, event_payload: { status: "triaging" } },
    });
    await f.slack.setStatus(source, "implementing", null);
    await f.slack.setStatus(source, "in_review", null);
    expect(f.api.threadReplyCalls).toBe(1);
    expect(statusOf(f, ts).map((m) => [m.ts, m.text])).toEqual([[old, "Status: *in review*"]]);
    expect((await f.store.getPostedComment(source.id, STATUS_MARKER, ""))?.comment_id).toBe(old);
  });

  it("a recorded comment marker returns its stored link with no thread read and no post", async () => {
    const f = await setup();
    const source = { type: "slack_thread" as const, id: sourceId("1800000043.000100"), link: "" };
    await f.store.recordPostedComment({ source_id: source.id, marker: "<!-- m2 -->", comment_id: "1800000043.000200", url: "https://slack.com/archives/x", body: "hi" });
    expect(await f.slack.postComment(source, "hi", "<!-- m2 -->")).toEqual({ url: "https://slack.com/archives/x" });
    expect(f.api.threadReplyCalls).toBe(0);
    expect(f.api.calls).toEqual([]);
  });

  it("a posted comment is recorded with its ts and link; a second post of the marker makes no call", async () => {
    const f = await setup();
    const thread = "1800000044.000100";
    const source = { type: "slack_thread" as const, id: sourceId(thread), link: "" };
    const a = await f.slack.postComment(source, "hello", "<!-- m3 -->");
    const posted = f.api.thread(thread)[0]!;
    expect(a.url).toBe(slackLink(CHANNEL, posted.ts, thread));
    expect(await f.store.getPostedComment(source.id, "<!-- m3 -->", "hello")).toMatchObject({ comment_id: posted.ts, url: a.url, same_body: true });
    const reads = f.api.threadReplyCalls;
    expect(await f.slack.postComment(source, "hello", "<!-- m3 -->")).toEqual(a);
    expect(f.api.threadReplyCalls).toBe(reads);
    expect(f.api.calls).toHaveLength(1);
  });

  it("a blocked comment or status is not posted or edited and leaves no record", async () => {
    const f = await setup();
    const ts = "1800000045.000100";
    const source = { type: "slack_thread" as const, id: sourceId(ts), link: "" };
    await f.slack.postComment(source, `leak ${FAKE_GITHUB_TOKEN}`, "<!-- leak2 -->");
    expect(f.api.calls.map((c) => c.text)).not.toContain(expect.stringContaining(FAKE_GITHUB_TOKEN));
    expect(await f.store.getPostedComment(source.id, "<!-- leak2 -->", "")).toBeNull();
    await f.slack.postComment(source, `leak ${FAKE_GITHUB_TOKEN}`, "<!-- leak2 -->");
    expect(f.api.calls).toHaveLength(1);
    expect(await f.store.getPostedComment(source.id, "<!-- leak2 -->", "")).toBeNull();

    f.scanner.scan = async () => ({ clean: false, findings: [{ rule: "known_secret", channel: "comment" }] });
    const calls = f.api.calls.length;
    await f.slack.setStatus(source, "triaging", null);
    expect(f.api.calls.length).toBe(calls);
    expect(await f.store.getPostedComment(source.id, STATUS_MARKER, "")).toBeNull();
  });
});

describe("slack source: 👀 on a command", () => {
  /** An item in review with PR 42, from a thread at `ts`. */
  async function inReview(f: F, ts: string): Promise<WorkItem> {
    const item = await specPending(f, ts);
    await deliver(f, press(ts, "sf_cmd:approve", "/approve"));
    await finishAll(f, "implement", { pr_number: 42 });
    return (await f.store.getWorkItem(item.id))!;
  }

  it("/verdict accept in a thread gets exactly one eyes reaction on its message; a redelivered markSeen adds none", async () => {
    const f = await setup();
    const ts = "1800000020.000100";
    const item = await inReview(f, ts);
    const before = f.api.reactions.length;
    await deliver(f, eventEnvelope(mention("1800000020.000200", "/verdict accept none looks right", { thread_ts: ts })));
    expect((await f.store.listVerdicts(item.id)).map((v) => v.comment_id)).toContain("1800000020.000200");
    const mine = () => f.api.reactions.filter((r) => r.ts === "1800000020.000200");
    expect(mine()).toEqual([{ channel: CHANNEL, ts: "1800000020.000200", name: "eyes" }]);

    await f.slack.markSeen(item.source, "1800000020.000200");
    expect(mine()).toHaveLength(1);
    // No other message got one from the verdict.
    expect(f.api.reactions.length - before).toBe(1);
  });

  it("does nothing for no comment id or a button press's action key", async () => {
    const f = await setup();
    const source = { type: "slack_thread" as const, id: sourceId("1800000021.000100"), link: "" };
    await f.slack.markSeen(source, null);
    await f.slack.markSeen(source, "action:1800000121.000001");
    expect(f.api.reactCalls).toBe(0);
  });

  it("a failed reaction (missing_scope) is a warning and the command still runs", async () => {
    const f = await setup();
    const ts = "1800000022.000100";
    const item = await inReview(f, ts);
    f.api.failReact = "missing_scope";
    await deliver(f, eventEnvelope(mention("1800000022.000200", "/verdict accept none fine", { thread_ts: ts })));
    expect((await f.store.listVerdicts(item.id)).map((v) => v.comment_id)).toContain("1800000022.000200");
    expect(f.api.reactCalls).toBeGreaterThan(0);
    expect(f.log.lines.some((l) => l.level === "warn" && l.msg === "mark seen failed" && String(l.fields?.error).includes("missing_scope"))).toBe(true);
  });

  it("HttpSlackApi.react calls reactions.add with the bot token and takes already_reacted as success", async () => {
    const requests: { url: string; auth: string; body: string }[] = [];
    let error: string | null = "already_reacted";
    const fn: FetchFn = async (url, init) => {
      requests.push({ url, auth: init.headers.authorization ?? "", body: init.body });
      return { status: 200, json: async () => (error === null ? { ok: true } : { ok: false, error }) };
    };
    const api = new HttpSlackApi({ get: async (name) => (name === SLACK_BOT_TOKEN ? fakeSecret(name, "test-bot-value") : null) }, fn);
    await api.react(CHANNEL, "1800000023.000200", "eyes");
    expect(requests).toEqual([{ url: "https://slack.com/api/reactions.add", auth: "Bearer test-bot-value", body: JSON.stringify({ channel: CHANNEL, timestamp: "1800000023.000200", name: "eyes" }) }]);
    error = "missing_scope";
    await expect(api.react(CHANNEL, "1800000023.000200", "eyes")).rejects.toThrow("slack reactions.add failed: missing_scope");
    error = null;
    await api.react(CHANNEL, "1800000023.000200", "eyes");
  });

  it("HttpSlackApi.downloadFile GETs only an https slack.com URL, with the bot token in the header only", async () => {
    const requests: { url: string; method: string; auth: string }[] = [];
    let type = "image/png";
    const download: DownloadFn = async (url, init) => {
      requests.push({ url, method: init.method, auth: init.headers.authorization ?? "" });
      return { status: 200, headers: { get: (h) => (h === "content-type" ? type : null) }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    };
    const noFetch: FetchFn = async () => { throw new Error("no Web API call"); };
    const api = new HttpSlackApi({ get: async (name) => (name === SLACK_BOT_TOKEN ? fakeSecret(name, "test-bot-value") : null) }, noFetch, undefined, undefined, download);
    const url = "https://files.slack.com/files-pri/T0TEAM-F0A/download/a.png";
    expect([...(await api.downloadFile(url, 10))]).toEqual([1, 2, 3]);
    expect(requests).toEqual([{ url, method: "GET", auth: "Bearer test-bot-value" }]);
    for (const bad of ["http://files.slack.com/a.png", "https://files.slack.com.evil.test/a.png", "https://evil.test/files.slack.com/a.png", "https://files.slack.com@evil.test/a.png", "not a url"]) {
      await expect(api.downloadFile(bad, 10)).rejects.toThrow("slack files.download failed: bad_url");
    }
    await expect(api.downloadFile(url, 2)).rejects.toThrow("slack files.download failed: too_large");
    // Without files:read Slack answers with its sign-in page.
    type = "text/html; charset=utf-8";
    await expect(api.downloadFile(url, 10)).rejects.toThrow("slack files.download failed: not_a_file");
    expect(requests).toHaveLength(3);
  });

  it("a top-level mention carries its image files, with no token; a reply in a thread carries none", async () => {
    const s = new SlackSource({
      api: new FakeSlackApi(), connect: (() => { throw new Error("not used"); }) as never, channels: [CHANNEL], scanner: { scan: async () => ({ clean: true }) } as never,
      store: { getWorkItemBySource: async () => null } as never, auth: {} as never, repo: { owner: "o", name: "r" }, log: recordingLog(),
    });
    const me = { team_id: TEAM, user_id: BOT };
    const files = [slackFile("F0A"), { id: "F0DOC", name: "notes.pdf", mimetype: "application/pdf", url_private: "https://files.slack.com/x.pdf" }];
    const top = await s.toEvent(eventEnvelope(mention("1800000024.000100", "fix this", { files })), me);
    expect(top?.event).toMatchObject({ kind: "item_requested", classify: true, files: [{ id: "F0A", name: "F0A.png", mimetype: "image/png", size: PNG.length, url: slackFile("F0A").url_private_download }] });
    const none = await s.toEvent(eventEnvelope(mention("1800000024.000200", "fix this")), me);
    expect(none?.event).not.toHaveProperty("files");
  });
});


