import { OwnerAuth } from "../src/core/authorize.js";
import { afterEach, describe, expect, it } from "vitest";
import type { UserId, WorkItem } from "../src/shared/types.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { ACTION_MAKE_TASK, cutNote, escapeSlack, proposalButtons, renderSpecMessage, toMrkdwn } from "../src/impl/source/slack-format.js";
import { runLocalCli } from "../src/core/local-cli.js";
import { commentEvent } from "../src/core/comment-event.js";
import { chatForm, commandFooter, commandState, commandsFor, helpReply, refusalText, specNotWaiting } from "../src/shared/commands.js";
import { HealthMonitor } from "../src/ui/health.js";
import { type ApiDeps, respond } from "../src/ui/server.js";
import { plainRefusal } from "../web/src/api.js";
import { en } from "../web/src/i18n/en.js";
import { answersDetail, splitAnswers, storedAnswers } from "../src/shared/command-notes.js";
import { NAMES_NO_ITEM } from "../src/impl/source/slack-notice-replies.js";
import { UNLINKED } from "../src/impl/source/slack-commands.js";
import { config, issueRef, triageSpec } from "./helpers/fakes/config.js";
import { itemModal } from "../src/impl/source/slack-modals.js";
import { PROJECT_KEY, issue, system } from "./helpers/store.js";
import { classifierAnswer } from "./helpers/classifier.js";
import { CHANNEL, OTHER_CHANNEL, TEAM, eventEnvelope, mention, message, modalPress, press, submission, FAKE_GITHUB_TOKEN, ApproveLLM, setup, stopListeners, type F, deliver, sourceId, itemOf, requested, specPending, fields } from "./helpers/slack.js";

afterEach(stopListeners);

describe("slack source: factory commands (issue #498)", () => {
  /** The code block a reply of printed lines starts with. */
  const block = (lines: readonly string[]) => `\`\`\`\n${escapeSlack(lines.join("\n"))}\n\`\`\``;
  /** What the CLI prints for `a` on the same store, as `who`. */
  const cli = (f: F, a: Parameters<typeof runLocalCli>[1], who = "github:1") =>
    runLocalCli({ answers: { split: splitAnswers, detail: answersDetail }, store: f.store, identity: { user: who as UserId, from: "cli_user" }, project: async () => null, read: async () => "", newId: () => "x" }, a);

  it("`list` in a channel and `show <id>` in a thread reply with the text `task list` and `task show` print", async () => {
    const f = await setup();
    const item = await specPending(f, "1800000030.000100");
    const sid = "local-chat-test";
    await f.store.createWorkItem(
      { source: { type: "local", id: sid, link: `local:${sid}` }, title: "a local task", requester_id: "github:1" as UserId, project: item.project, problem: "p", resources: [] },
      { kind: "user", id: "github:1" as UserId },
    );
    await deliver(f, eventEnvelope(mention("1800000030.000200", "list")));
    await deliver(f, eventEnvelope(mention("1800000030.000300", `show ${item.id}`, { thread_ts: "1800000030.000100" })));
    const list = (await cli(f, { action: "list" })).lines;
    expect(list.join("\n")).toContain("a local task");
    expect(f.api.thread("1800000030.000200").map((m) => m.text)).toEqual([block(list)]);
    const show = (await cli(f, { action: "show", id: item.id })).lines;
    expect(f.api.thread("1800000030.000100").find((m) => m.text?.startsWith("```"))?.text).toBe(block(show));
    // A read stores nothing, and a redelivery posts nothing more.
    expect(await f.store.listCliCommandsAfter(0, 10)).toEqual([]);
  });

  it("an unlinked account gets one reply saying so; only `/link` and `help` are answered for it", async () => {
    const f = await setup();
    await deliver(f, eventEnvelope(mention("1800000031.000100", "list", { user: "U0STRANGER" })));
    await deliver(f, eventEnvelope(mention("1800000031.000200", "help", { user: "U0STRANGER" })));
    const [refusal] = f.api.thread("1800000031.000100");
    expect(f.api.thread("1800000031.000100")).toHaveLength(1);
    expect(refusal!.text).toContain("This Slack account is not linked to a factory user, so the command was not run");
    const help = f.api.thread("1800000031.000200")[0]!.text!;
    expect(help).toContain("/link &lt;code&gt;");
    expect(help).not.toContain("`list`");
  });

  it("`mode` and `settings` writes get one refusal until #479 and write nothing; reads work", async () => {
    const f = await setup();
    for (const [ts, text] of [["1800000032.000200", "mode auto"], ["1800000032.000300", "settings set max_loops 9"]]) {
      await deliver(f, eventEnvelope(mention(ts!, text!)));
      const replies = f.api.thread(ts!);
      expect(replies, text).toHaveLength(1);
      expect(replies[0]!.text).toContain("signed command passports (issue #479)");
    }
    expect(await f.store.listSettingChanges(10)).toEqual([]);
    await deliver(f, eventEnvelope(mention("1800000032.000500", "settings history")));
    expect(f.api.thread("1800000032.000500")[0]!.text).toContain("no settings changes yet");
  });

  it("`merge` and item commands outside an item's thread get one reply naming where they work", async () => {
    const f = await setup();
    await deliver(f, eventEnvelope(mention("1800000033.000100", "merge")));
    expect(f.api.thread("1800000033.000100").map((m) => m.text)).toEqual(["`merge` works only in a work item's thread: post it there, after a mention of the bot."]);
  });

  it("`merge` in the thread of a Slack item stores one row, and the controller refuses it with its own reason", async () => {
    const f = await setup();
    const item = await specPending(f, "1800000034.000100");
    await deliver(f, eventEnvelope(mention("1800000034.000200", "merge", { thread_ts: "1800000034.000100" })));
    expect((await f.store.listCliCommandsAfter(0, 10)).map((c) => [c.command, c.args])).toEqual([["merge", { item: item.id }]]);
    await f.controller.tickCommands();
    await f.controller.tickOutbox();
    const refusals = f.api.thread("1800000034.000100").filter((m) => m.text?.startsWith("`/merge` was not applied:"));
    expect(refusals.map((m) => m.text)).toEqual([expect.stringContaining("is not waiting for a merge")]);
    expect(fields(await f.store.getWorkItem(item.id))).toEqual(fields(item));
  });

  it("`help` lists only what the sender may run there: no item command in a channel, and none for a user without the role", async () => {
    const f = await setup();
    await specPending(f, "1800000035.000100");
    await deliver(f, eventEnvelope(mention("1800000035.000200", "help")));
    await deliver(f, eventEnvelope(mention("1800000035.000300", "help", { thread_ts: "1800000035.000100" })));
    await deliver(f, eventEnvelope(mention("1800000035.000400", "help", { thread_ts: "1800000035.000100", user: "U0BOB" })));
    const channel = f.api.thread("1800000035.000200")[0]!.text!;
    expect(channel).toContain("`list`");
    expect(channel).not.toContain("approve");
    const replies = f.api.thread("1800000035.000100").filter((m) => m.text?.startsWith("Commands you can run in this item"));
    expect(replies).toHaveLength(2);
    expect(replies[0]!.text).toContain("`approve [notes]`");
    expect(replies[1]!.text).not.toContain("approve");
    expect(replies[1]!.text).toContain("`list`");
  });

  it("a reply longer than Slack's limits is cut to them, with a note naming the CLI command and linking the item", async () => {
    const f = await setup();
    const item = await specPending(f, "1800000036.000100");
    const long = Array.from({ length: 3000 }, (_, i) => `line ${i} ${"x".repeat(90)}`).join("\n");
    await f.store.recordItemMessage({ work_item_id: item.id, marker: "<!-- long -->", body: long, actor: "github:1" });
    await deliver(f, eventEnvelope(mention("1800000036.000200", `show ${item.id}`)));
    const [reply] = f.api.thread("1800000036.000200");
    const blocks = reply!.blocks as { text: { text: string } }[];
    expect(blocks).toHaveLength(45);
    for (const b of blocks) expect(b.text.text.length).toBeLessThanOrEqual(3000);
    expect(item.source.link).toMatch(/^https:\/\//);
    expect(blocks.at(-1)!.text.text).toBe(cutNote(`factory task show ${item.id}`, item.source.link));
    expect(blocks.at(-1)!.text.text).toContain(`<${item.source.link}|`);
  });

  it("makes no Slack call before the command is stored, and a failing Slack API does not stop it being applied", async () => {
    const f = await setup();
    const ts = "1800000037.000100";
    const item = await specPending(f, ts);
    const down = async () => {
      throw new Error("slack is down");
    };
    f.api.postMessage = down;
    f.api.updateMessage = down;
    f.api.threadReplies = down;
    const calls = f.api.calls.length;
    await deliver(f, eventEnvelope(mention("1800000037.000200", "/approve ship it", { thread_ts: ts })));
    expect(f.api.calls.length).toBe(calls);
    expect((await f.store.listCliCommandsAfter(0, 10)).map((c) => [c.key.startsWith("cli:slack-"), c.actor, c.command, c.args])).toEqual([
      [true, "github:1", "approve", { item: item.id, text: "ship it" }],
    ]);
    await f.controller.tickIntake();
    const after = (await f.store.getWorkItem(item.id))!;
    expect(after.stage).toBe("RUNNING");
    expect((await f.store.listStateChanges(item.id)).at(-1)).toMatchObject({ reason: "spec_approved", actor: { kind: "user", id: "github:1" } });
  });

  it("a mention in plain words outside an item's thread is a request: a press of its button starts a work item, as `task create` does", async () => {
    const f = await setup();
    await deliver(f, eventEnvelope(mention("1800000038.000100", "list the open bugs in the parser")));
    expect(await itemOf(f, "1800000038.000100")).toBeNull();
    await deliver(f, press("1800000038.000100", ACTION_MAKE_TASK, "list the open bugs in the parser"));
    expect((await itemOf(f, "1800000038.000100"))?.title).toBe("list the open bugs in the parser");
  });
});

describe("slack source: one help and refusal text (issue #528)", () => {
  const repo = { owner: "o", name: "r" };
  /** The whole text of each thread reply that starts with `prefix`: every section block, as a long reply spans several. */
  const replies = (f: F, ts: string, prefix: string) =>
    f.api.thread(ts).filter((m) => m.text?.startsWith(prefix)).map((m) =>
      (m.blocks ?? []).flatMap((b) => {
        const s = b as { type?: string; text?: { text?: string } };
        return s.type === "section" && s.text?.text !== undefined ? [s.text.text] : [];
      }).join("\n")
    );

  /** The item API as the page of `actor` reads it, its approve_spec checked by the local auth plugin on the project, as compose.ts wires it. */
  async function dashboard(f: F, actor: string, id: string) {
    const auth = new OwnerAuth(f.store);
    const d: ApiDeps = {
      store: f.store, scanner: f.scanner, clock: f.clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], f.clock),
      commands: {
        actor: actor as UserId, source: "config", token: "t",
        allowed: (action) => auth.authorize({ user_id: actor as UserId }, action, { kind: "project", id: PROJECT_KEY }),
      },
    };
    const r = await respond(d, { method: "GET", url: `/api/v1/items/${encodeURIComponent(id)}`, host: "127.0.0.1:4310" });
    return JSON.parse(r.body) as { commands: { name: string; allowed: boolean; reason: string | null }[]; replies: { refusal: string | null }[] };
  }

  it("/help outside an item's thread answers in the mention's thread: how to start work and how to link an account", async () => {
    const f = await setup();
    await deliver(f, eventEnvelope(mention("1800000060.000100", "/help")));
    await deliver(f, eventEnvelope(mention("1800000060.000300", "help", { thread_ts: "1800000060.000200" })));
    for (const ts of ["1800000060.000100", "1800000060.000200"]) {
      const [help, ...more] = f.api.thread(ts);
      expect(more, ts).toEqual([]);
      expect(help!.text).toMatch(/^Commands you can run here/);
      expect(help!.text).toContain("`&lt;request in plain words&gt;`");
      expect(help!.text).toContain("`/link &lt;code&gt;`");
      expect(help!.text).not.toContain("/approve");
    }
    expect(await f.store.listWorkItems(10)).toEqual([]);
  });

  it("/help in an item's thread lists the commands that apply now in the same text as the issue /help reply for that state", async () => {
    const f = await setup();
    const ts = "1800000061.000100";
    const item = await specPending(f, ts);
    await deliver(f, eventEnvelope(mention("1800000061.000200", "/help", { thread_ts: ts })));
    const [help] = replies(f, ts, "Commands you can run in this item");
    const state = commandState(item);
    const now = commandsFor(state).filter((c) => c.name !== "help");
    expect(now.map((c) => c.name)).toEqual(["approve", "reject", "revise"]);
    for (const c of now) {
      expect(helpReply(state)).toContain(`- \`${c.usage}\` **(now)**: ${c.description}.`);
      // The same words, each command shown without its slash, as typed after the mention.
      expect(help).toContain(toMrkdwn(chatForm(`- \`${c.usage}\`: ${c.description}.`), repo));
    }
    expect(help).toContain("`@software-factory help`");
    expect(help).not.toMatch(/(^|[\s`(])\/[a-z]/);
  });

  it("in an item's thread, `@bot /approve` and `@bot approve` both approve; outside one, a bare `approve` is a request", async () => {
    const f = await setup();
    const slashed = await specPending(f, "1800000062.000100");
    const bare = await specPending(f, "1800000062.000200");
    await deliver(f, eventEnvelope(mention("1800000062.000300", "/approve ship it", { thread_ts: "1800000062.000100" })));
    await deliver(f, eventEnvelope(mention("1800000062.000400", "approve ship it", { thread_ts: "1800000062.000200" })));
    await f.controller.tickIntake();
    const a = (await f.store.getWorkItem(slashed.id))!;
    const b = (await f.store.getWorkItem(bare.id))!;
    expect(fields(b)).toEqual(fields(a));
    expect(b.stage).toBe("RUNNING");
    expect((await f.store.listCliCommandsAfter(0, 10)).map((c) => [c.command, c.args])).toEqual([
      ["approve", { item: slashed.id, text: "ship it" }],
      ["approve", { item: bare.id, text: "ship it" }],
    ]);
    await requested(f, "1800000062.000500", "approve");
    expect((await itemOf(f, "1800000062.000500"))?.title).toBe("approve");
  });
  it("the same command refused for the same reason reads the same on GitHub, the CLI, Slack and the dashboard", async () => {
    const f = await setup();
    const want = refusalText("/approve", specNotWaiting("triaging"));
    // One triaging item per surface: an issue for GitHub, the CLI and the dashboard; a thread for Slack.
    const gh = (await f.store.createWorkItem(issue(71), system)).item;
    const cli = (await f.store.createWorkItem(issue(72), system)).item;
    const app = (await f.store.createWorkItem(issue(73), system)).item;
    await requested(f, "1800000063.000100", "please add a scope gate");
    f.gh.queue.push(commentEvent(issueRef(71), "101", { provider: "github", subject: "1" }, "/approve")!);
    await f.store.recordAppCommandRequest({ key: "app-528", actor: "github:1" as UserId, command: "approve", args: { work_item_id: app.id } });
    await deliver(f, eventEnvelope(mention("1800000063.000200", "/approve", { thread_ts: "1800000063.000100" })));
    await f.controller.tickIntake();
    await f.controller.tickCommands();
    const typed = await runLocalCli({ answers: { split: splitAnswers, detail: answersDetail }, store: f.store, identity: { user: "github:1" as UserId, from: "cli_user" }, project: async () => null, read: async () => "", newId: () => "x" }, {
      action: "command", command: "approve", id: cli.id, text: "",
    });
    const stored = (await dashboard(f, "github:1", app.id)).replies[0]!.refusal!;
    const table: [string, string][] = [
      ["github", f.gh.comments.find((c) => c.source.id === gh.source.id && c.marker.startsWith("<!-- factory:refused:"))!.body],
      ["cli", typed.lines.join("\n")],
      ["slack", f.api.thread("1800000063.000100").find((m) => m.text?.startsWith("```"))!.text!],
      ["dashboard (stored)", stored],
    ];
    for (const [surface, text] of table) expect({ surface, text }).toEqual({ surface, text: expect.stringContaining(want) });
    expect(stored).toBe(want);
    // The dashboard shows it as plain text; the stored row keeps the backticks.
    expect(plainRefusal("spec_not_waiting", stored)).toBe(en["refusal.spec_not_waiting"]);
    // The CLI and Slack refused before any write: no `cli:` row (Slack's go through the CLI's), only the others' rows.
    expect((await f.store.listCliCommandsAfter(0, 10)).filter((c) => c.key.startsWith("cli:"))).toEqual([]);
  });

  it("a linked non-owner sees approve disallowed on the dashboard, and Slack refuses the approve with that same text", async () => {
    const f = await setup();
    const ts = "1800000064.000100";
    const item = await specPending(f, ts);
    const page = await dashboard(f, "github:2", item.id);
    expect(page.commands.map((c) => [c.name, c.allowed, c.reason])).toEqual(
      ["approve", "reject", "revise"].map((n) => [n, false, "only the owner may send this command"]),
    );
    expect((await dashboard(f, "github:1", item.id)).commands.map((c) => c.name)).toEqual(["approve", "reject", "revise"]);
    await deliver(f, eventEnvelope(mention("1800000064.000200", "approve", { thread_ts: ts, user: "U0BOB" })));
    const [refused] = f.api.thread(ts).filter((m) => m.text?.includes("was not applied"));
    expect(refused!.text).toContain(refusalText("/approve", page.commands[0]!.reason!));
  });
});

describe("slack source: commands with no slash after a mention (issue #541)", () => {
  /** The stored CLI rows, as command and arguments. */
  const rows = async (f: F) => (await f.store.listCliCommandsAfter(0, 50)).map((c) => [c.command, c.args]);
  /** The inbox events of the Slack source from `after`, without their comment IDs. */
  const events = async (f: F, after: number) =>
    (await f.store.listInboxAfter("slack_thread", after, 50)).map((r) => {
      const { comment_id: _id, ...e } = r.event as unknown as Record<string, unknown>;
      return e;
    });
  const lastSeq = async (f: F) => (await f.store.listInboxAfter("slack_thread", 0, 500)).at(-1)?.seq ?? 0;

  it("in an item's thread, `@bot revise <feedback>` stores and applies the same command as `@bot /revise <feedback>`", async () => {
    const f = await setup();
    const slashed = await specPending(f, "1800000070.000100");
    const bare = await specPending(f, "1800000070.000200");
    await deliver(f, eventEnvelope(mention("1800000070.000300", "/revise narrower scope\nkeep the flag", { thread_ts: "1800000070.000100" })));
    await deliver(f, eventEnvelope(mention("1800000070.000400", "revise narrower scope\nkeep the flag", { thread_ts: "1800000070.000200" })));
    await f.controller.tickIntake();
    expect(await rows(f)).toEqual([
      ["revise", { item: slashed.id, text: "narrower scope\nkeep the flag" }],
      ["revise", { item: bare.id, text: "narrower scope\nkeep the flag" }],
    ]);
    const a = (await f.store.getWorkItem(slashed.id))!;
    const b = (await f.store.getWorkItem(bare.id))!;
    expect(fields(b)).toEqual(fields(a));
    expect(b).toMatchObject({ stage: "NEW", spec_feedback: "narrower scope\nkeep the flag" });
  });

  // One test per command (2026-11-20): the five in one test took about 4 s alone, so a busy machine timed it out.
  it.each(["approve, but fix the tests", "retry once more", "reject duplicate emails", "resolve keep ours", "merge"].map((text, i) => [text, i] as const))(
    "the table command %s stores the same row bare as with its slash", async (text, i) => {
    {
      const f = await setup();
      const slashed = await specPending(f, `18000000${71 + i}.000100`);
      const bare = await specPending(f, `18000000${71 + i}.000200`);
      await deliver(f, eventEnvelope(mention(`18000000${71 + i}.000300`, `/${text}`, { thread_ts: slashed.source.id.split(":")[3] })));
      await deliver(f, eventEnvelope(mention(`18000000${71 + i}.000400`, text, { thread_ts: bare.source.id.split(":")[3] })));
      await f.controller.tickIntake();
      await f.controller.tickCommands();
      const [r1, r2] = await rows(f);
      expect(r1, text).toEqual([r1![0], { ...(r1![1] as object), item: slashed.id }]);
      expect(r2, text).toEqual([r1![0], { ...(r1![1] as object), item: bare.id }]);
      if (text === "merge") {
        // The controller refuses both the same way, with its own reason: neither item waits for a merge.
        await f.controller.tickOutbox();
        const refusals = (ts: string) => f.api.thread(ts).filter((m) => m.text?.startsWith("`/merge` was not applied:") && m.text.includes("is not waiting for a merge")).length;
        expect([refusals(`18000000${71 + i}.000100`), refusals(`18000000${71 + i}.000200`)]).toEqual([1, 1]);
      }
      expect(fields(await f.store.getWorkItem(bare.id)), text).toEqual(fields(await f.store.getWorkItem(slashed.id)));
    }
  });

  it("budget, verdict, standing and link bare after a mention in an item's thread are the same events as with the slash", async () => {
    const f = await setup();
    const item = await specPending(f, "1800000080.000100");
    const thread_ts = "1800000080.000100";
    for (const [n, text] of ["budget 50000", "verdict accept none fine", "standing accept spec-t1"].entries()) {
      const from = await lastSeq(f);
      await deliver(f, eventEnvelope(mention(`18000000${81 + n}.000100`, `/${text}`, { thread_ts })));
      await deliver(f, eventEnvelope(mention(`18000000${81 + n}.000200`, text, { thread_ts })));
      const [slashed, bare, ...more] = await events(f, from);
      expect(more, text).toEqual([]);
      expect(bare, text).toEqual(slashed);
      expect(slashed!.kind, text).not.toBe("plain_comment");
    }
    // `link <code>`: an unlinked account links itself in the thread with the bare word as with `/link`.
    for (const [who, user, typed] of [["U0CAROL", "github:3", "link code-carol"], ["U0DAVE", "github:4", "/link code-dave"]] as const) {
      await f.store.createLinkCode(user as UserId, `code-${who === "U0CAROL" ? "carol" : "dave"}`);
      await deliver(f, eventEnvelope(mention(`1800000085.00010${who === "U0CAROL" ? 1 : 2}`, typed, { thread_ts, user: who })));
      expect(await f.store.resolveLink("slack", who), typed).toBe(user);
    }
    expect((await f.store.getWorkItem(item.id))?.blocked_reason).toBe("spec_pending");
  });

  it("outside an item's thread, a bare command word is a request (a press starts its item); the slash form gets the refusal naming the bare form", async () => {
    const f = await setup();
    await requested(f, "1800000090.000100", "reject duplicate emails");
    await requested(f, "1800000090.000200", "budget the parser work");
    expect((await itemOf(f, "1800000090.000100"))?.title).toBe("reject duplicate emails");
    expect((await itemOf(f, "1800000090.000200"))?.title).toBe("budget the parser work");
    await deliver(f, eventEnvelope(mention("1800000090.000300", "/reject duplicate emails")));
    expect(f.api.thread("1800000090.000300").map((m) => m.text)).toEqual([
      "`reject &lt;reason&gt;` works only in a work item's thread: post it there, after a mention of the bot.",
    ]);
    expect(await itemOf(f, "1800000090.000300")).toBeNull();
    expect(await rows(f)).toEqual([]);
  });

  it("a reply in an item's thread with no mention still needs the slash: a bare word is a plain comment", async () => {
    const f = await setup();
    const ts = "1800000091.000100";
    const item = await specPending(f, ts);
    const from = await lastSeq(f);
    await deliver(f, eventEnvelope(message("1800000091.000200", "revise narrower scope", { thread_ts: ts })));
    expect((await events(f, from)).map((e) => [e.kind, e.body])).toEqual([["plain_comment", "revise narrower scope"]]);
    expect(await rows(f)).toEqual([]);
    expect((await f.store.getWorkItem(item.id))?.blocked_reason).toBe("spec_pending");
    await deliver(f, eventEnvelope(message("1800000091.000300", "/revise narrower scope", { thread_ts: ts })));
    expect(await rows(f)).toEqual([["revise", { item: item.id, text: "narrower scope" }]]);
  });
});

/** Answers every plain reply with `entries` (item IDs from the test), as the interpreter's model would. */
class ScriptedLLM implements LLMProvider {
  entries: { item: string; command: string; args: string }[] = [];
  async complete(req: LLMRequest): Promise<LLMResponse> {
    const label = classifierAnswer(req);
    if (label) return label;
    const parsed = { kind: "commands", entries: this.entries };
    return { text: JSON.stringify(parsed), parsed, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } };
  }
}

describe("slack source: proposal buttons (issue #584)", () => {
  type Btn = { action_id: string; value: string };
  const buttonsOf = (m: { blocks?: readonly unknown[] | undefined }): Btn[] =>
    ((m.blocks ?? []).find((b) => (b as { type: string }).type === "actions") as { elements: Btn[] } | undefined)?.elements ?? [];
  const PROPOSAL_TEXT = /^The factory read (one command|\d+ commands)/;

  /** A plain reply in thread `ts` answered with `entries`; the posted proposal message and its proposal ID. */
  async function propose(f: F, llm: ScriptedLLM, ts: string, reply_ts: string, entries: ScriptedLLM["entries"]) {
    llm.entries = entries;
    await deliver(f, eventEnvelope(message(reply_ts, "please do what we said", { thread_ts: ts })));
    const msg = f.api.thread(ts).find((m) => PROPOSAL_TEXT.test(m.text ?? ""))!;
    const id = buttonsOf(msg).find((b) => b.action_id === "sf_proposal_all")!.value;
    return { msg, id };
  }

  /** A press, then the controller's command step. */
  async function pressed(f: F, ts: string, action_id: string, value: string, user = "U0ALICE") {
    await deliver(f, press(ts, action_id, value, user));
    await f.controller.tickCommands();
  }

  const replies = (f: F, ts: string, re: RegExp) => f.api.thread(ts).filter((m) => re.test(m.text ?? ""));
  const statuses = async (f: F, id: string) => (await f.store.listCommandProposals(id)).map((r) => [r.idx, r.status, r.answered_by, r.refusal]);

  it("stores one pending row per proposed command, once, and posts one button each plus Confirm all and Cancel, built by the button builder", async () => {
    const llm = new ScriptedLLM();
    const f = await setup({ llm });
    const ts = "1800000090.000100";
    const a = await specPending(f, ts);
    const b = await specPending(f, "1800000090.000200");
    const { msg, id } = await propose(f, llm, ts, "1800000090.000300", [
      { item: a.id, command: "approve", args: "ship it" },
      { item: b.id, command: "reject", args: "not needed any more" },
    ]);
    expect(buttonsOf(msg)).toEqual(proposalButtons(id, ["approve", "reject"]));
    expect(buttonsOf(msg).map((x) => x.action_id)).toEqual(["sf_proposal:0", "sf_proposal:1", "sf_proposal_all", "sf_proposal_cancel"]);
    // Values carry the proposal ID and index only: no command text, no args.
    expect(buttonsOf(msg).map((x) => x.value)).toEqual([`${id}:0`, `${id}:1`, id, id]);
    expect(JSON.stringify(buttonsOf(msg))).not.toMatch(/ship it|not needed/);
    expect((await f.store.listCommandProposals(id)).map((r) => [r.idx, r.work_item_id, r.command, r.args, r.author_id, r.status])).toEqual([
      [0, a.id, "approve", "ship it", "slack:U0ALICE", "pending"],
      [1, b.id, "reject", "not needed any more", "slack:U0ALICE", "pending"],
    ]);
    // The same reply delivered again (a new event ID for the same message) stores nothing new and posts nothing more.
    await deliver(f, eventEnvelope(message("1800000090.000300", "please do what we said", { thread_ts: ts }), "Ev0AGAIN584"));
    expect(await f.store.listCommandProposals(id)).toHaveLength(2);
    expect(replies(f, ts, PROPOSAL_TEXT)).toHaveLength(1);
    expect((await f.store.getWorkItem(a.id))!.blocked_reason).toBe("spec_pending");
    expect((await f.store.getWorkItem(b.id))!.stage).not.toBe("CLOSED");
  });

  it("a confirm applies its command once, with the args read from the store; a second confirm applies nothing and gets one reply", async () => {
    const llm = new ScriptedLLM();
    const f = await setup({ llm });
    const ts = "1800000091.000100";
    const a = await specPending(f, ts);
    const { id } = await propose(f, llm, ts, "1800000091.000200", [{ item: a.id, command: "approve", args: "ship it" }]);
    await pressed(f, ts, "sf_proposal:0", `${id}:0`);
    const after = (await f.store.getWorkItem(a.id))!;
    expect(after.stage).toBe("RUNNING");
    const approved = (await f.store.listStateChanges(a.id)).filter((c) => c.reason === "spec_approved");
    expect(approved).toHaveLength(1);
    expect(approved[0]!.actor).toEqual({ kind: "user", id: "github:1" });
    expect(approved[0]!.detail?.note).toBe("ship it");
    expect(await statuses(f, id)).toEqual([[0, "applied", "github:1", null]]);
    // The press stored one confirm row as the linked user; the args are not on it.
    expect((await f.store.listCliCommandsAfter(0, 50)).map((c) => [c.command, c.actor, c.args])).toEqual([
      ["proposal_confirm", "github:1", { item: a.id, proposal: id, index: 0 }],
    ]);

    await pressed(f, ts, "sf_proposal:0", `${id}:0`);
    await pressed(f, ts, "sf_proposal_all", id);
    expect((await f.store.getWorkItem(a.id))!.version).toBe(after.version);
    const again = replies(f, ts, /^Nothing was applied this time/);
    expect(again).toHaveLength(2);
    for (const r of again) expect(r.text).toContain("was already applied");
  });

  it("a command refused at confirm time (the item moved on) gets one reply saying why, and its row is marked refused", async () => {
    const llm = new ScriptedLLM();
    const f = await setup({ llm });
    const ts = "1800000092.000100";
    const a = await specPending(f, ts);
    const { id } = await propose(f, llm, ts, "1800000092.000200", [{ item: a.id, command: "approve", args: "" }]);
    await deliver(f, eventEnvelope(mention("1800000092.000300", "/approve", { thread_ts: ts })));
    await f.controller.tickCommands();
    const moved = (await f.store.getWorkItem(a.id))!;
    expect(moved.stage).toBe("RUNNING");
    await pressed(f, ts, "sf_proposal:0", `${id}:0`);
    expect((await f.store.getWorkItem(a.id))!.version).toBe(moved.version);
    const [row] = await f.store.listCommandProposals(id);
    expect(row).toMatchObject({ status: "refused", answered_by: "github:1" });
    expect(row!.refusal).toContain("implementing");
    const refused = replies(f, ts, /^`\/approve` was not applied/);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.text).toContain(escapeSlack(row!.refusal!));
  });

  it("a press is checked like the typed command: a linked presser who is not the owner is refused; an unlinked one gets one refusal and stores nothing", async () => {
    const llm = new ScriptedLLM();
    const f = await setup({ llm });
    const ts = "1800000093.000100";
    const a = await specPending(f, ts);
    const { id } = await propose(f, llm, ts, "1800000093.000200", [{ item: a.id, command: "approve", args: "" }]);
    const before = await f.store.getWorkItem(a.id);

    await pressed(f, ts, "sf_proposal:0", `${id}:0`, "U0CAROL");
    expect(replies(f, ts, /not linked to a factory user/)).toHaveLength(1);
    expect(await f.store.listCliCommandsAfter(0, 50)).toEqual([]);
    expect(await statuses(f, id)).toEqual([[0, "pending", null, null]]);

    await pressed(f, ts, "sf_proposal:0", `${id}:0`, "U0BOB");
    expect(await f.store.getWorkItem(a.id)).toEqual(before);
    const [row] = await f.store.listCommandProposals(id);
    expect(row).toMatchObject({ status: "refused", answered_by: "github:2" });
    // The refusal a typed `/approve` from the same account gets.
    expect(row!.refusal).toContain("only the owner may send this command");
    expect(replies(f, ts, /^`\/approve` was not applied/)).toHaveLength(1);
  });

  it("Confirm all applies the pending commands in index order; one refused command does not stop the others", async () => {
    const llm = new ScriptedLLM();
    const f = await setup({ llm });
    const ts = "1800000094.000100";
    const a = await specPending(f, ts);
    const b = await specPending(f, "1800000094.000200");
    const c = await specPending(f, "1800000094.000300");
    const { id } = await propose(f, llm, ts, "1800000094.000400", [
      { item: a.id, command: "approve", args: "" },
      { item: b.id, command: "approve", args: "" },
      { item: c.id, command: "approve", args: "" },
    ]);
    // b moves on before the press, so its approve is refused then.
    await deliver(f, eventEnvelope(mention("1800000094.000500", "/approve", { thread_ts: "1800000094.000200" })));
    await f.controller.tickCommands();
    const order: string[] = [];
    const transition = f.store.transition.bind(f.store);
    f.store.transition = async (input) => {
      if (input.reason === "spec_approved") order.push(input.id);
      return transition(input);
    };
    await pressed(f, ts, "sf_proposal_all", id);
    expect(order).toEqual([a.id, c.id]);
    expect((await statuses(f, id)).map(([i, st]) => [i, st])).toEqual([[0, "applied"], [1, "refused"], [2, "applied"]]);
    expect(replies(f, ts, /^`\/approve` was not applied/)).toHaveLength(1);
  });

  it("Cancel stores no command and applies nothing; a later confirm applies nothing either", async () => {
    const llm = new ScriptedLLM();
    const f = await setup({ llm });
    const ts = "1800000095.000100";
    const a = await specPending(f, ts);
    const { id } = await propose(f, llm, ts, "1800000095.000200", [{ item: a.id, command: "approve", args: "" }]);
    const before = await f.store.getWorkItem(a.id);
    await pressed(f, ts, "sf_proposal_cancel", id);
    expect(await f.store.listCliCommandsAfter(0, 50)).toEqual([]);
    expect(await f.store.getWorkItem(a.id)).toEqual(before);
    expect(await statuses(f, id)).toEqual([[0, "cancelled", "github:1", null]]);
    expect(replies(f, ts, /^Cancelled by/)).toHaveLength(1);

    await pressed(f, ts, "sf_proposal_all", id);
    expect(await f.store.getWorkItem(a.id)).toEqual(before);
    expect(replies(f, ts, /^Nothing was applied this time/)[0]!.text).toContain("was already cancelled");
  });

  it("a press with a value not shaped as a proposal's starts nothing", async () => {
    const llm = new ScriptedLLM();
    const f = await setup({ llm });
    const ts = "1800000096.000100";
    const a = await specPending(f, ts);
    const { id } = await propose(f, llm, ts, "1800000096.000200", [{ item: a.id, command: "approve", args: "" }]);
    await pressed(f, ts, "sf_proposal:0", `${id}:1`);
    await pressed(f, ts, "sf_proposal_all", "/approve ship it");
    expect(await f.store.listCliCommandsAfter(0, 50)).toEqual([]);
    expect(await statuses(f, id)).toEqual([[0, "pending", null, null]]);
  });

  it("a reply on a GitHub issue stays plain text with no buttons; its proposal is still stored once", async () => {
    const llm = new ScriptedLLM();
    const f = await setup({ llm });
    const a = await specPending(f, "1800000097.000100");
    await f.store.createWorkItem(issue(84), system);
    llm.entries = [{ item: a.id, command: "approve", args: "" }];
    f.gh.queue.push(commentEvent(issueRef(84), "584", { provider: "github", subject: "1" }, "approve the slack one please")!);
    await f.controller.tickIntake();
    await f.controller.tickOutbox();
    const posted = f.gh.comments.find((c) => c.marker === "<!-- factory:suggest:584 -->")!;
    expect(posted.body).toMatch(PROPOSAL_TEXT);
    expect(posted.body).not.toMatch(/sf_proposal|"button"|Confirm all/);
    const id = /<!-- factory:proposal:(prop_[0-9a-f]+):approve -->/.exec(posted.body)![1]!;
    expect((await f.store.listCommandProposals(id)).map((r) => [r.work_item_id, r.author_id, r.status])).toEqual([[a.id, "github:1", "pending"]]);
    expect((await f.store.getWorkItem(a.id))!.blocked_reason).toBe("spec_pending");
  });
});

describe("slack source: spec messages and their modals", () => {
  const D3 = [
    { question: "Fail the job, or only warn?", reason: "A failing job blocks merges.", options: ["Fail the job", "Only warn"], default: "Fail the job", owner_only: false },
    { question: "Name the step?", reason: "It shows in CI.", options: [], default: "scope", owner_only: false },
    { question: "Run on forks?", reason: "Forks have no secrets.", options: [], default: "No", owner_only: true },
  ];
  const specMsg = (f: F, ts: string) => f.api.thread(ts).find((m) => m.text?.startsWith("Needs your approval:"))!;
  const sections = (m: { blocks?: readonly unknown[] }) =>
    (m.blocks ?? []).filter((b) => (b as { type: string }).type === "section").map((b) => (b as { text: { text: string } }).text.text);
  const labels = (m: { blocks?: readonly unknown[] }) =>
    ((m.blocks ?? []).find((b) => (b as { type: string }).type === "actions") as { elements: { text: { text: string } }[] }).elements.map((e) => e.text.text);
  type Input = { block_id: string; label: { text: string }; element: { initial_value?: string; multiline?: boolean } };
  const cliRows = async (f: F) => (await f.store.listCliCommandsAfter(0, 50)).map((c) => ({ key: c.key, actor: c.actor, command: c.command, args: c.args }));
  /** A press of a spec message's button, its envelope ID and the trigger_id it carries. */
  const pressSpec = (ts: string, action: string, item: WorkItem, user = "U0ALICE") => {
    const env = press(ts, action, item.id, user);
    const payload = env.payload as { trigger_id: string; actions: { action_ts: string }[] };
    return { env, trigger: payload.trigger_id, action_ts: payload.actions[0]!.action_ts };
  };
  const viewOf = (f: F, i = 0) => f.api.views[i]!.view as { callback_id: string; private_metadata: string; title: { text: string }; submit: { text: string }; blocks: Input[] };

  it("renders the first line with a View button, In short and one Decisions line each with its proposed default, for 0, 1 and 3 decisions", async () => {
    for (const n of [0, 1, 3]) {
      const f = await setup();
      const ts = `18000003${n}0.000100`;
      const item = await specPending(f, ts, { ...triageSpec, decisions: D3.slice(0, n) });
      const m = specMsg(f, ts);
      const s = sections(m);
      expect(s[0]).toBe("Needs your approval: please add a scope gate");
      expect(s[1]).toBe("*In short*\nAS-IS: nothing checks the scope.\nTO-BE: CI checks the scope.");
      if (n === 0) expect(s.some((t) => t.startsWith("*Decisions*"))).toBe(false);
      else {
        expect(s[2]!.split("\n")).toEqual([
          "*Decisions*",
          ...D3.slice(0, n).map((d, i) => `${i + 1}. ${escapeSlack(d.question)} _Proposed default: ${d.default}_`),
        ]);
      }
      // No dashboard_url: no Full spec link and no 127.0.0.1 anywhere; the first section's View button names the item.
      expect(JSON.stringify(m.blocks)).not.toMatch(/Full spec|127\.0\.0\.1/);
      expect((m.blocks![0] as { accessory: { action_id: string; value: string } }).accessory).toMatchObject({ action_id: "sf_view", value: item.id });
      // Buttons: Approve with defaults, Other… with a decision, Reject…, then the verdicts; no per-decision "Default: …" button.
      const verdicts = ["Good", "Bad", "Feedback"];
      expect(labels(m)).toEqual(n === 0 ? ["Approve with defaults", "Reject…", ...verdicts] : ["Approve with defaults", "Other…", "Reject…", ...verdicts]);
      expect(JSON.stringify(m.blocks)).not.toContain("Default:");
    }
  });

  it("leaves out Problem, Applied defaults, Done when, In scope, Out of scope, Files and Risk", async () => {
    const f = await setup();
    const ts = "1800000340.000100";
    await specPending(f, ts, {
      ...triageSpec, decisions: D3, applied_defaults: ["Run on Linux only."], in_scope: ["the CI job"], out_of_scope: ["the docs"],
    });
    const text = JSON.stringify(specMsg(f, ts).blocks);
    for (const h of ["Problem", "Applied defaults", "Done when", "In scope", "Out of scope", "Files", "Risk"]) expect(text).not.toContain(h);
  });

  it("the Full spec link goes to an https slack.dashboard_url when set, with no View button", async () => {
    const f = await setup({ dashboard_url: "https://factory.example.com/" });
    const ts = "1800000341.000100";
    const item = await specPending(f, ts);
    expect(sections(specMsg(f, ts)).at(-1)).toBe(`<https://factory.example.com/app/items/${item.id}|Full spec>`);
    expect(JSON.stringify(specMsg(f, ts).blocks)).not.toContain("sf_view");
  });

  it("Approve with defaults stores one approve with no answer lines, keyed on the press, as the linked user, and posts nothing", async () => {
    const f = await setup();
    const ts = "1800000342.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: D3 });
    const posts = f.api.calls.length;
    const p = pressSpec(ts, "sf_spec_approve", item);
    // The press and Slack's redelivery of it, both taken in before the controller applies anything.
    await deliver(f, p.env, { ...p.env, envelope_id: "env-again" });
    expect(await cliRows(f)).toEqual([{ key: `cli:slack-${TEAM}-U0ALICE-${p.action_ts}`, actor: "github:1", command: "approve", args: { item: item.id } }]);
    // Nothing posted: the only call after is the controller's status edit once it applied the approve.
    expect(f.api.calls.slice(posts).filter((c) => c.method === "postMessage")).toEqual([]);
    expect(f.api.views).toEqual([]);
    await f.controller.tickCommands();
    expect((await f.store.getWorkItem(item.id))!.stage).toBe("RUNNING");
  });

  it("Other… opens one field per decision before the envelope is acked, labelled and prefilled; its submit stores one approve with the non-blank answers", async () => {
    const f = await setup();
    const ts = "1800000343.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: D3 });
    const p = pressSpec(ts, "sf_spec_other", item);
    let ackedAtOpen: boolean | null = null;
    f.api.onOpenView = () => (ackedAtOpen = f.socket.acks.includes(String(p.env.envelope_id)));
    await deliver(f, p.env);
    expect(ackedAtOpen).toBe(false);
    expect(f.api.views.map((v) => v.trigger_id)).toEqual([p.trigger]);
    const view = viewOf(f);
    expect([view.title.text, view.submit.text]).toEqual(["Answer the decisions", "Approve"]);
    expect(view.blocks.map((b) => [b.label.text, b.element.initial_value])).toEqual(D3.map((d, i) => [`${i + 1}. ${d.question}`, d.default]));
    expect(await cliRows(f)).toEqual([]);

    const sub = submission({ id: "V0ANSWERS", callback_id: view.callback_id, private_metadata: view.private_metadata }, { d1: "Only warn", d2: "  ", d3: "Yes, on forks too" });
    await deliver(f, sub);
    expect(await cliRows(f)).toEqual([
      { key: "cli:slack-view-V0ANSWERS", actor: "github:1", command: "approve", args: { item: item.id, text: "1: Only warn\n3: Yes, on forks too" } },
    ]);
    // The same view submitted again: nothing more is stored.
    await deliver(f, { ...sub, envelope_id: "env-resubmit" });
    expect(await cliRows(f)).toHaveLength(1);
    await f.controller.tickCommands();
    const approved = (await f.store.listStateChanges(item.id)).find((c) => c.reason === "spec_approved")!;
    expect(storedAnswers(approved.detail).map((a) => a.answer)).toEqual(["Only warn", "scope", "Yes, on forks too"]);
  });

  it("Reject… opens one reason field; its submit stores one reject with that reason", async () => {
    const f = await setup();
    const ts = "1800000344.000100";
    const item = await specPending(f, ts);
    await deliver(f, pressSpec(ts, "sf_spec_reject", item).env);
    const view = viewOf(f);
    expect([view.title.text, view.submit.text]).toEqual(["Reject spec", "Reject"]);
    expect(view.blocks).toHaveLength(1);
    expect(view.blocks[0]!.label.text).toBe("Reason");
    await deliver(f, submission({ id: "V0REJECT", callback_id: view.callback_id, private_metadata: view.private_metadata }, { reason: "not needed\nany more" }));
    expect(await cliRows(f)).toEqual([{ key: "cli:slack-view-V0REJECT", actor: "github:1", command: "reject", args: { item: item.id, text: "not needed any more" } }]);
  });

  it("an unlinked presser or submitter gets the refusal in the thread; nothing is stored and no modal opens", async () => {
    const f = await setup();
    const ts = "1800000345.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: D3 });
    for (const a of ["sf_spec_approve", "sf_spec_other", "sf_spec_reject"]) await deliver(f, pressSpec(ts, a, item, "U0STRANGER").env);
    await deliver(f, submission({ id: "V0STRANGER", callback_id: "sf_spec_answers", private_metadata: item.source.id }, { d1: "x" }, "U0STRANGER"));
    expect(f.api.thread(ts).filter((m) => m.text?.includes("not linked to a factory user"))).toHaveLength(4);
    expect(await cliRows(f)).toEqual([]);
    expect(f.api.views).toEqual([]);
  });

  it("after the spec left needs approval, Approve with defaults and Other… get the stale reply; nothing is stored and no modal opens", async () => {
    const f = await setup();
    const ts = "1800000346.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: D3 });
    await deliver(f, pressSpec(ts, "sf_spec_approve", item).env);
    await f.controller.tickCommands();
    const rows = (await cliRows(f)).length;
    await deliver(f, pressSpec(ts, "sf_spec_approve", item).env);
    await deliver(f, pressSpec(ts, "sf_spec_other", item).env);
    expect(f.api.thread(ts).filter((m) => JSON.stringify(m.blocks ?? []).includes("That button is from an earlier step"))).toHaveLength(2);
    expect(await cliRows(f)).toHaveLength(rows);
    expect(f.api.views).toEqual([]);
  });

  it("a failed views.open is logged once, not retried, and stores nothing", async () => {
    const f = await setup();
    const ts = "1800000347.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: D3 });
    f.api.failViews = "expired_trigger_id";
    let opens = 0;
    f.api.onOpenView = () => opens++;
    const p = pressSpec(ts, "sf_spec_other", item);
    await deliver(f, p.env);
    expect(opens).toBe(1);
    expect(f.socket.acks).toContain(String(p.env.envelope_id));
    expect(f.log.lines.filter((l) => l.msg.includes("views.open failed"))).toHaveLength(1);
    expect(JSON.stringify(f.log.lines)).toContain("expired_trigger_id");
    expect(await cliRows(f)).toEqual([]);
  });

  it("the spec message and its buttons are scanned as one message; a modal is scanned before views.open and a blocked one is withheld", async () => {
    const f = await setup();
    const scanned: string[] = [];
    const scan = f.scanner.scan.bind(f.scanner);
    f.scanner.scan = async (kind, text) => (scanned.push(text), scan(kind, text));
    const ts = "1800000348.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: D3 });
    expect(scanned.some((t) => t.includes("Needs your approval: please add a scope gate") && t.includes("sf_spec_approve") && t.includes("sf_spec_reject"))).toBe(true);

    // A modal carrying a known secret (planted here, past the spec's own scan): never opened, one withheld notice.
    f.scanner.scan = async (kind, text) => scan(kind, text.includes('"type":"modal"') ? `${text} ${FAKE_GITHUB_TOKEN}` : text);
    await deliver(f, pressSpec(ts, "sf_spec_other", item).env);
    expect(f.api.views).toEqual([]);
    expect(f.api.thread(ts).filter((m) => m.text?.includes("withheld by the leak scanner"))).toHaveLength(1);
    expect(await cliRows(f)).toEqual([]);
  });

  it("every section is at most 3000 characters; a long one is cut with the cut note", () => {
    const link = "https://factory.example.com/app/items/wi_1";
    const long = { in_short: ["AS-IS: a.", "TO-BE: b."], decisions: [{ n: 1, text: "x".repeat(5000), default: "y" }] };
    const m = renderSpecMessage(long, { id: "wi_1", title: "t" }, { owner: "o", name: "r" }, link);
    const s = sections(m);
    for (const t of s) expect(t.length).toBeLessThanOrEqual(3000);
    expect(s[2]!.endsWith(cutNote("factory task show wi_1", link))).toBe(true);
  });

  it("a needs-approval status with no status message posts nothing; a later status posts one, and the next edits it in place", async () => {
    const f = await setup();
    const source = { type: "slack_thread" as const, id: sourceId("1800000349.000100"), link: "" };
    await f.slack.setStatus(source, "needs_approval", null);
    expect(f.api.calls).toEqual([]);
    await f.slack.setStatus(source, "implementing", null);
    await f.slack.setStatus(source, "in_review", null);
    expect(f.api.calls.map((c) => [c.method, c.text])).toEqual([["postMessage", "Status: *implementing*"], ["updateMessage", "Status: *in review*"]]);
  });
});

describe("slack source: replies under a notice (design 05-sources)", () => {
  const rows = async (f: F) => (await f.store.listCliCommandsAfter(0, 50)).map((c) => [c.command, c.args]);
  const itemCount = async (f: F) => (await f.store.listWorkItems(50)).length;
  const needsYou = (it: WorkItem) => ({
    kind: "needs_you" as const, work_item_id: it.id, title: it.title ?? "", reason: "ready to merge", close_reason: null, thread_url: null, count: 1,
  });
  const summary = { kind: "summary" as const, work_item_id: null, title: "", reason: "", close_reason: null, thread_url: null, count: 2 };

  /** Posts one notice naming `items` (none: a summary only) and returns its ts. */
  async function notice(f: F, items: readonly WorkItem[], channel = CHANNEL): Promise<string> {
    await f.slack.notifyOwner(items.length > 0 ? items.map(needsYou) : [summary]);
    return f.api.messages.filter((m) => m.channel === channel && m.thread_ts === undefined).at(-1)!.ts;
  }

  /** A local work item: `merge` stores its merge row (a Slack item's merge is refused as not local). */
  async function localItem(f: F, n: number): Promise<WorkItem> {
    const source = { type: "local", id: `local-notice-${n}`, link: `local:local-notice-${n}` };
    return (await f.store.createWorkItem({ source, title: `Local ${n}`, requester_id: "github:1" as UserId, project: PROJECT_KEY, problem: "p", resources: [] }, system)).item;
  }

  /** A which-item press: its block names the question (the reply's event ID), its value the item. */
  function whichPress(ts: string, index: number, value: string, question: string, user = "U0ALICE"): Record<string, unknown> {
    const p = press(ts, `sf_notice_item:${index}`, value, user);
    const payload = p.payload as { actions: Record<string, unknown>[] };
    payload.actions[0]!.block_id = `sf_notice_item:${question}`;
    return p;
  }

  it('"go ahead and merge" under a one-item "ready to merge" notice queues that item\'s merge as `merge` does, and makes no item', async () => {
    const f = await setup();
    const item = await localItem(f, 1);
    const ts = await notice(f, [item]);
    expect(f.api.messages.find((m) => m.ts === ts)!.text).toContain("🙋 Needs you: ");
    await deliver(f, eventEnvelope(mention("1800000300.000200", "go ahead and merge", { thread_ts: ts })));
    expect(await rows(f)).toEqual([["merge", { item: item.id }]]);
    expect(await itemCount(f)).toBe(1);
    expect(await f.store.listInboxAfter("slack_thread", 0, 50)).toEqual([]);
  });

  it("a command's answer posts in the notice's thread, not in the item's own thread: the source's and the controller's", async () => {
    const f = await setup();
    const thread = "1800000301.000100";
    const item = await specPending(f, thread);
    const ts = await notice(f, [item]);
    const before = f.api.thread(thread).length;
    // `merge` and `resolve` while the spec waits: each stored, then refused by the controller with its own reason.
    await deliver(f, eventEnvelope(mention("1800000301.000200", "go ahead and merge", { thread_ts: ts })));
    await deliver(f, eventEnvelope(mention("1800000301.000300", "resolve", { thread_ts: ts })));
    expect((await rows(f)).map(([command]) => command)).toEqual(["merge", "resolve"]);
    await f.controller.tickCommands();
    await f.controller.tickOutbox();
    const answers = f.api.thread(ts).map((m) => m.text ?? "");
    expect(answers.some((t) => t.startsWith("`/merge` was not applied:") && t.includes("is not waiting for a merge"))).toBe(true);
    expect(answers.some((t) => t.startsWith("`/resolve` was not applied"))).toBe(true);
    expect(f.api.thread(thread).slice(before).filter((m) => /was not applied/.test(m.text ?? ""))).toEqual([]);
  });

  const FORMS = ["merge", "approve", "retry", "revise narrower scope", "reject duplicate request", "resolve", "/revise narrower scope", "go ahead and merge"];
  for (const form of FORMS) {
    it(`\`${form}\` under a one-item notice reads as in the item's own thread`, async () => {
      const f = await setup();
      const [a, b] = [await specPending(f, "1800000310.000100"), await specPending(f, "1800000310.000200")];
      const ts = await notice(f, [a]);
      const bBefore = f.api.thread("1800000310.000200").length;
      await deliver(f, eventEnvelope(mention("1800000310.000300", form, { thread_ts: ts })));
      await deliver(f, eventEnvelope(mention("1800000310.000400", form, { thread_ts: "1800000310.000200" })));
      await f.controller.tickCommands();
      await f.controller.tickOutbox();
      // The notice's reply stored the same row for `a` as the thread's for `b`.
      const stored = (await rows(f)).map(([command, args]) => [command, { ...(args as object), item: (args as { item: string }).item === a.id ? "a" : "b" }]);
      const same = (r: unknown[]) => JSON.stringify([r[0], { ...(r[1] as object), item: "" }]);
      expect(stored.map((r) => (r[1] as { item: string }).item)).toEqual(["a", "b"]);
      expect(new Set(stored.map(same)).size).toBeLessThanOrEqual(1);
      expect(fields(await f.store.getWorkItem(a.id))).toEqual(fields(await f.store.getWorkItem(b.id)));
      const answers = (ms: { text?: string }[]) => ms.map((m) => (m.text ?? "").replaceAll(a.id, "X").replaceAll(b.id, "X")).filter((t) => /was not applied/.test(t));
      expect(answers(f.api.thread(ts))).toEqual(answers(f.api.thread("1800000310.000200").slice(bBefore)));
      expect(await itemCount(f)).toBe(2);
    });
  }

  it("a notice naming two items asks which, with one button per item; nothing runs before a press; a press runs the reply on that item as the presser", async () => {
    const f = await setup();
    const [a, b] = [await localItem(f, 1), await localItem(f, 2)];
    const ts = await notice(f, [a, b]);
    await deliver(f, eventEnvelope(mention("1800000320.000200", "go ahead and merge", { thread_ts: ts }), "Ev0WHICH1"));
    const [question, ...more] = f.api.thread(ts);
    expect(more).toEqual([]);
    expect(question!.text).toContain("Which one");
    const actions = question!.blocks!.find((x) => (x as { type: string }).type === "actions") as { block_id: string; elements: { action_id: string; value: string }[] };
    expect(actions.elements.map((e) => [e.action_id, e.value])).toEqual([["sf_notice_item:0", a.id], ["sf_notice_item:1", b.id]]);
    expect(actions.block_id).toBe("sf_notice_item:Ev0WHICH1");
    expect(await f.store.getNoticeQuestion("Ev0WHICH1")).toMatchObject({ channel: CHANNEL, notice_ts: ts, text: "go ahead and merge" });
    expect(await rows(f)).toEqual([]);
    // An item the notice does not name, or an unknown question: nothing.
    await deliver(f, whichPress(ts, 0, "wi_not_named", "Ev0WHICH1"), whichPress(ts, 0, a.id, "Ev0OTHER"));
    expect(await rows(f)).toEqual([]);
    await deliver(f, whichPress(ts, 1, b.id, "Ev0WHICH1"));
    expect(await rows(f)).toEqual([["merge", { item: b.id }]]);
    expect((await f.store.listCliCommandsAfter(0, 50))[0]!.actor).toBe("github:1");
    expect(await itemCount(f)).toBe(2);
  });

  it("an unlinked account gets the usual refusal in the notice's thread, for a reply and for a press, and nothing is stored", async () => {
    const f = await setup();
    const [a, b] = [await localItem(f, 1), await localItem(f, 2)];
    const one = await notice(f, [a]);
    await deliver(f, eventEnvelope(mention("1800000330.000200", "go ahead and merge", { thread_ts: one, user: "U0EVE" })));
    expect(f.api.thread(one).map((m) => m.text)).toEqual([toMrkdwn(UNLINKED, { owner: "o", name: "r" })]);
    const two = await notice(f, [a, b]);
    await deliver(f, eventEnvelope(mention("1800000330.000300", "merge", { thread_ts: two }), "Ev0WHICH2"));
    await deliver(f, whichPress(two, 0, a.id, "Ev0WHICH2", "U0EVE"));
    expect(f.api.thread(two).at(-1)!.text).toBe(toMrkdwn(UNLINKED, { owner: "o", name: "r" }));
    expect(await rows(f)).toEqual([]);
    expect(await itemCount(f)).toBe(2);
  });

  it("no reply under a notice makes an item: words with no command get one reply naming the commands, with nothing stored and no model call", async () => {
    let calls = 0;
    const llm: LLMProvider = { complete: (r) => (calls++, new ApproveLLM().complete(r)) };
    const f = await setup({ llm });
    const item = await specPending(f, "1800000340.000100");
    const ts = await notice(f, [item]);
    const before = calls;
    await deliver(f, eventEnvelope(mention("1800000340.000200", "please build a dashboard for this", { thread_ts: ts })));
    await f.controller.tickCommands();
    const [reply, ...more] = f.api.thread(ts);
    expect(more).toEqual([]);
    expect(reply!.text).toContain("names no command");
    expect(reply!.text).toContain("`approve [notes]`");
    expect(reply!.blocks!.some((x) => (x as { type: string }).type === "actions")).toBe(false);
    expect([calls - before, await itemCount(f), (await rows(f)).length]).toEqual([0, 1, 0]);
    expect(await f.store.listInboxAfter("slack_thread", 0, 50)).toHaveLength(2); // the request and its press only
  });

  it("a notice that names no item (a summary) gets one reply saying so, and makes no item", async () => {
    const f = await setup();
    const ts = await notice(f, []);
    await deliver(f, eventEnvelope(mention("1800000350.000200", "go ahead and merge", { thread_ts: ts })));
    expect(f.api.thread(ts).map((m) => m.text)).toEqual([toMrkdwn(NAMES_NO_ITEM, { owner: "o", name: "r" })]);
    expect([await itemCount(f), (await rows(f)).length]).toEqual([0, 0]);
  });

  it("a slash reply with no mention under a notice runs; a reply with neither is not read", async () => {
    const f = await setup();
    const item = await localItem(f, 1);
    const ts = await notice(f, [item]);
    await deliver(f, eventEnvelope(message("1800000360.000200", "merge it now please", { thread_ts: ts })));
    expect([f.api.thread(ts).length, (await rows(f)).length]).toEqual([0, 0]);
    await deliver(f, eventEnvelope(message("1800000360.000300", "/merge", { thread_ts: ts })));
    expect(await rows(f)).toEqual([["merge", { item: item.id }]]);
  });

  it("the notices channel is read for replies under a notice even when it is not in slack.channels; nothing else there is read", async () => {
    const f = await setup({ notify_channel: OTHER_CHANNEL });
    const item = await localItem(f, 1);
    const ts = await notice(f, [item], OTHER_CHANNEL);
    await deliver(f, eventEnvelope(mention("1800000370.000100", "please make a thing", { channel: OTHER_CHANNEL })));
    await deliver(f, eventEnvelope(mention("1800000370.000300", "go ahead and merge", { channel: OTHER_CHANNEL, thread_ts: ts })));
    expect(await rows(f)).toEqual([["merge", { item: item.id }]]);
    expect(f.api.thread("1800000370.000100", OTHER_CHANNEL)).toEqual([]);
    // A thread there with no record is a notice posted before the records: it names no item.
    await deliver(f, eventEnvelope(mention("1800000370.000500", "approve", { channel: OTHER_CHANNEL, thread_ts: "1700000000.000100" })));
    expect(f.api.thread("1700000000.000100", OTHER_CHANNEL).map((m) => m.text)).toEqual([toMrkdwn(NAMES_NO_ITEM, { owner: "o", name: "r" })]);
    expect([await itemCount(f), await f.store.listInboxAfter("slack_thread", 0, 50)]).toEqual([1, []]);
  });

  it("a mention in a thread that is neither an item nor a notice still makes an item from the thread", async () => {
    const f = await setup();
    await notice(f, [await localItem(f, 1)]);
    await deliver(f, eventEnvelope(mention("1800000380.000200", "please add a scope gate", { thread_ts: "1800000380.000100" })));
    expect(await itemOf(f, "1800000380.000100")).not.toBeNull();
  });
});

describe('slack source: "go ahead and merge" in an item\'s own thread', () => {
  it("is `merge`, in any case; other wording keeps today's reading", async () => {
    const f = await setup();
    const ts = "1800000390.000100";
    await specPending(f, ts);
    const merges = async () => (await f.store.listCliCommandsAfter(0, 50)).filter((c) => c.command === "merge").length;
    await deliver(f, eventEnvelope(mention("1800000390.000200", "merge", { thread_ts: ts })));
    await deliver(f, eventEnvelope(mention("1800000390.000300", "Go Ahead And Merge", { thread_ts: ts })));
    expect(await merges()).toBe(2);
    await deliver(f, eventEnvelope(mention("1800000390.000400", "go ahead and merge it after lunch", { thread_ts: ts })));
    expect(await merges()).toBe(2);
    const last = (await f.store.listInboxAfter("slack_thread", 0, 50)).at(-1)!.event;
    expect(last).toMatchObject({ kind: "plain_comment", body: "go ahead and merge it after lunch" });
  });
});

describe("slack source: View in Slack, the item modal (design 05-sources)", () => {
  const NOTIFY = "C0NOTICES";
  const D1 = [{ question: "Fail the job, or only warn?", reason: "A failing job blocks merges.", options: [], default: "Fail the job", owner_only: false }];
  type Block = { type: string; text?: { text: string }; elements?: { action_id: string; text: { text: string } }[] };
  type View = { callback_id: string; private_metadata: string; title: { text: string }; submit?: unknown; blocks: Block[] };
  const sectionTexts = (v: View) => v.blocks.filter((b) => b.type === "section").map((b) => b.text!.text);
  const buttonsOf = (v: View) => v.blocks.find((b) => b.type === "actions")?.elements?.map((e) => [e.text.text, e.action_id]) ?? [];
  const cliRows = async (f: F) => (await f.store.listCliCommandsAfter(0, 50)).map((c) => ({ key: c.key, actor: c.actor, command: c.command, args: c.args }));
  /** A View press on a message in `channel` (a spec message's thread, or a top-level notice line). */
  const viewPress = (item_id: string, channel = CHANNEL, user = "U0ALICE", thread_ts?: string) => {
    const env = press(thread_ts ?? "1800000000.999999", "sf_view", item_id, user);
    const payload = env.payload as Record<string, unknown>;
    payload.channel = { id: channel };
    payload.container = { type: "message", channel_id: channel, ...(thread_ts ? { thread_ts } : {}) };
    if (!thread_ts) payload.message = { ts: "1800000000.999999" };
    return env;
  };
  /** The open item modal as a press inside it names it. */
  const opened = (f: F, i = 0) => ({ id: `V0ITEM${i}`, callback_id: (f.api.views[i]!.view as View).callback_id, private_metadata: (f.api.views[i]!.view as View).private_metadata });
  /** A local item (no Slack thread), moved to `patch`, with one factory message `body` on its thread. */
  async function localItem(f: F, sid: string, patch: Record<string, unknown>, body: string): Promise<WorkItem> {
    const { item } = await f.store.createWorkItem(
      { source: { type: "local", id: sid, link: `local:${sid}` }, title: `local ${sid}`, requester_id: "github:1" as UserId, project: PROJECT_KEY, problem: "p", resources: [] },
      { kind: "user", id: "github:1" as UserId },
    );
    await f.store.transition({ id: item.id, expected_version: item.version, patch: patch as never, actor: system, reason: "x" });
    await f.store.recordItemMessage({ work_item_id: item.id, marker: `<!-- factory:test:${sid} -->`, body });
    return (await f.store.getWorkItem(item.id))!;
  }
  const SPEC_PATCH = { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" };
  const MERGE_PATCH = { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" };
  const specBody = ["## Factory spec", "", "### In short", "AS-IS: a.", "TO-BE: **b**.", "", "### Decisions for you", "1. Name it? Proposed default: x.", "", commandFooter({ phase: "spec_pending", has_pr: false })].join("\n");

  it("View on a waiting spec opens the item modal: title, state, reason, the spec as mrkdwn, Approve, Other… and Reject…; views.open is the only Slack call", async () => {
    const f = await setup();
    const ts = "1800000400.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: D1 });
    const [calls, reads, ids] = [f.api.calls.length, f.api.threadReplyCalls, f.api.identityCalls];
    const env = viewPress(item.id, CHANNEL, "U0ALICE", ts);
    await deliver(f, env);
    expect(f.api.views.map((v) => v.trigger_id)).toEqual([(env.payload as { trigger_id: string }).trigger_id]);
    const v = f.api.views[0]!.view as View;
    expect([v.callback_id, v.private_metadata, v.title.text, v.submit]).toEqual(["sf_item", item.id, "Work item", undefined]);
    const s = sectionTexts(v);
    expect(s[0]).toBe("*please add a scope gate*\nState: spec waiting for approval\nNeeds you for: spec to approve");
    // The whole spec as mrkdwn (its heading bold, the parts the spec message leaves out included), not just In short.
    expect(s[1]!.startsWith("*Factory spec*")).toBe(true);
    expect(s.slice(1).join("\n")).toContain("AS-IS: nothing checks the scope.");
    expect(s.slice(1).join("\n")).toContain("*Done when*");
    expect(s.join("\n")).not.toMatch(/<!--|Commands you can reply with now/);
    expect(buttonsOf(v)).toEqual([["Approve", "sf_spec_approve"], ["Other…", "sf_spec_other"], ["Reject…", "sf_spec_reject"]]);
    // Store reads only: no post, update, thread read or identity call; no 127.0.0.1 in any message or modal.
    expect([f.api.calls.length, f.api.threadReplyCalls, f.api.identityCalls, f.api.updatedViews, f.api.pushedViews]).toEqual([calls, reads, ids, [], []]);
    expect(JSON.stringify([f.api.messages, f.api.views])).not.toContain("127.0.0.1");
    expect(await cliRows(f)).toEqual([]);
  });

  it("a spec whose comment offers no approve (it changes no file here) has no Approve in its modal", async () => {
    const f = await setup();
    const item = await localItem(f, "view-nothing", SPEC_PATCH, ["## Factory spec", "", "### In short", "AS-IS: a.", "", commandFooter({ phase: "spec_pending", has_pr: false }, ["approve"])].join("\n"));
    const view = itemModal(item, (await f.store.listItemMessages(item.id)).map((m) => m.body), { owner: "o", name: "r" }) as unknown as View;
    expect(buttonsOf(view)).toEqual([["Reject…", "sf_spec_reject"]]);
  });

  it("Approve inside the modal stores the thread button's approve; Other… and Reject… open their modal with views.push", async () => {
    const f = await setup();
    const ts = "1800000401.000100";
    const item = await specPending(f, ts, { ...triageSpec, decisions: D1 });
    await deliver(f, viewPress(item.id, CHANNEL, "U0ALICE", ts));
    const view = opened(f);
    const other = modalPress(view, "sf_spec_other", item.id);
    await deliver(f, other, modalPress(view, "sf_spec_reject", item.id));
    expect(f.api.views).toHaveLength(1);
    expect(f.api.pushedViews.map((v) => v.trigger_id)[0]).toBe((other.payload as { trigger_id: string }).trigger_id);
    expect(f.api.pushedViews.map((v) => [(v.view as View).callback_id, (v.view as View).private_metadata])).toEqual([["sf_spec_answers", item.source.id], ["sf_spec_reject", item.source.id]]);
    const approve = modalPress(view, "sf_spec_approve", item.id);
    await deliver(f, approve);
    const action_ts = (approve.payload as { actions: { action_ts: string }[] }).actions[0]!.action_ts;
    expect(await cliRows(f)).toEqual([{ key: `cli:slack-${TEAM}-U0ALICE-${action_ts}`, actor: "github:1", command: "approve", args: { item: item.id } }]);
    // A Slack item's answers stay in its thread, as for the thread's buttons: the modal is not updated.
    expect(f.api.updatedViews).toEqual([]);
    await f.controller.tickCommands();
    expect((await f.store.getWorkItem(item.id))!.stage).toBe("RUNNING");
  });

  it("an unlinked presser opens no modal and makes no Slack call; a View from an unlisted channel that is not the notices channel does nothing", async () => {
    const f = await setup();
    const ts = "1800000402.000100";
    const item = await specPending(f, ts);
    const calls = f.api.calls.length;
    await deliver(f, viewPress(item.id, CHANNEL, "U0STRANGER", ts), viewPress(item.id, OTHER_CHANNEL));
    expect([f.api.views, f.api.calls.length, f.api.updatedViews, f.api.pushedViews]).toEqual([[], calls, [], []]);
  });

  it("a local item's View from the notices channel (not listed): Approve stores the command, posts nothing and updates the modal to one line (owner answers 1 and 2)", async () => {
    const f = await setup({ notify_channel: NOTIFY });
    const item = await localItem(f, "view-spec", SPEC_PATCH, specBody);
    await deliver(f, viewPress(item.id, NOTIFY));
    const v = f.api.views[0]!.view as View;
    expect(sectionTexts(v)[0]).toBe("*local view-spec*\nState: spec waiting for approval\nNeeds you for: spec to approve");
    expect(sectionTexts(v)[1]).toBe("*Factory spec*\n\n*In short*\nAS-IS: a.\nTO-BE: *b*.\n\n*Decisions for you*\n1. Name it? Proposed default: x.");
    expect(buttonsOf(v).map(([l]) => l)).toEqual(["Approve", "Other…", "Reject…"]);
    const posts = f.api.calls.length;
    await deliver(f, modalPress(opened(f), "sf_spec_approve", item.id));
    expect((await cliRows(f)).map((r) => [r.actor, r.command, r.args])).toEqual([["github:1", "approve", { item: item.id }]]);
    expect(f.api.calls.length).toBe(posts);
    expect(f.api.updatedViews.map((u) => [u.view_id, sectionTexts(u.view as View)])).toEqual([["V0ITEM0", ["Approved. The factory answers in the item's own thread."]]]);
  });

  it("a local item's Reject… pushes the reason modal; its submit stores the reject and updates the item modal; an unlinked press gets the refusal line", async () => {
    const f = await setup({ notify_channel: NOTIFY });
    const item = await localItem(f, "view-reject", SPEC_PATCH, specBody);
    await deliver(f, viewPress(item.id, NOTIFY));
    await deliver(f, modalPress(opened(f), "sf_spec_reject", item.id, "U0STRANGER"));
    expect(sectionTexts(f.api.updatedViews[0]!.view as View)[0]).toMatch(/^This Slack account is not linked to a factory user/);
    expect(f.api.pushedViews).toEqual([]);
    await deliver(f, modalPress(opened(f), "sf_spec_reject", item.id));
    const pushed = f.api.pushedViews[0]!.view as View;
    expect([pushed.callback_id, pushed.private_metadata]).toEqual(["sf_spec_reject", item.id]);
    await deliver(f, submission({ id: "V0PUSHED", callback_id: pushed.callback_id, private_metadata: pushed.private_metadata, root_view_id: "V0ITEM0" }, { reason: "not now" }));
    expect(await cliRows(f)).toEqual([{ key: "cli:slack-view-V0PUSHED", actor: "github:1", command: "reject", args: { item: item.id, text: "not now" } }]);
    expect(f.api.updatedViews.map((u) => [u.view_id, sectionTexts(u.view as View)[0]]).at(-1)).toEqual(["V0ITEM0", "Rejected. The factory answers in the item's own thread."]);
    expect(f.api.messages).toEqual([]);
  });

  it("a ready-to-merge item's modal has a Merge button; Merge stores one merge command as the linked user", async () => {
    const f = await setup();
    const item = await localItem(f, "view-merge", MERGE_PATCH, "Review passed. Ready to merge.");
    await deliver(f, viewPress(item.id));
    const v = f.api.views[0]!.view as View;
    expect(sectionTexts(v)).toEqual(["*local view-merge*\nState: waiting for a human merge\nNeeds you for: ready to merge", "Review passed. Ready to merge."]);
    expect(buttonsOf(v)).toEqual([["Merge", "sf_merge"]]);
    const merge = modalPress(opened(f), "sf_merge", item.id);
    await deliver(f, merge, { ...merge, envelope_id: "env-merge-again" });
    expect((await cliRows(f)).map((r) => [r.actor, r.command, r.args])).toEqual([["github:1", "merge", { item: item.id }]]);
    expect(sectionTexts(f.api.updatedViews[0]!.view as View)).toEqual(["Merge requested. The factory answers in the item's own thread."]);
    // A Merge press on an item no longer ready to merge stores nothing: the modal says what it is now.
    await f.store.transition({ id: item.id, expected_version: item.version, patch: { blocked_on: "none", blocked_reason: null }, actor: system, reason: "x" });
    await deliver(f, modalPress(opened(f), "sf_merge", item.id));
    expect(await cliRows(f)).toHaveLength(1);
    expect(sectionTexts(f.api.updatedViews.at(-1)!.view as View)[0]).toMatch(/^That button is from an earlier step, so it did nothing now\. The item is now in review\.$/);
  });

  it("every modal body passes the egress scan before views.open; a withheld one shows the withheld notice and no blocked text", async () => {
    const f = await setup();
    const ts = "1800000403.000100";
    const item = await specPending(f, ts);
    const scan = f.scanner.scan.bind(f.scanner);
    const scanned: string[] = [];
    f.scanner.scan = async (kind, text) => (scanned.push(text), scan(kind, text.includes('"callback_id":"sf_item"') ? `${text} ${FAKE_GITHUB_TOKEN}` : text));
    await deliver(f, viewPress(item.id, CHANNEL, "U0ALICE", ts));
    expect(scanned.some((t) => t.includes("please add a scope gate") && t.includes("sf_spec_approve"))).toBe(true);
    const v = f.api.views[0]!.view as View;
    expect(sectionTexts(v)).toEqual([expect.stringContaining("withheld by the leak scanner")]);
    expect(JSON.stringify(v)).not.toMatch(/scope gate|sf_spec_approve/);
  });

  it("stays within Slack's limits: at most 100 blocks, each section at most 3000 characters; a cut body ends with the factory task show note", () => {
    const item = { id: "wi_long", title: "t", stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", source: { type: "local", id: "x", link: "" } } as unknown as WorkItem;
    const v = itemModal(item, [Array.from({ length: 4000 }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n")], { owner: "o", name: "r" }) as unknown as View;
    expect(v.blocks.length).toBeLessThanOrEqual(100);
    for (const t of sectionTexts(v)) expect(t.length).toBeLessThanOrEqual(3000);
    expect(sectionTexts(v).at(-1)).toBe(cutNote("factory task show wi_long"));
  });
});
