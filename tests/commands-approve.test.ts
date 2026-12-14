import { describe, expect, it } from "vitest";
import { commandState, commandsFor, parseComment } from "../src/shared/commands.js";
import { autoApprovedFooter, utcMinute } from "../src/shared/spec-comment.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import type { SourceRef, UserId, WorkItem, WorkItemId } from "../src/shared/types.js";
import { runLocalCli, shortItemId } from "../src/core/local-cli.js";
import { githubCommand } from "../src/core/command-inbox.js";
import type { AuthProvider } from "../src/shared/auth-provider.js";
import { answersDetail, splitAnswers, storedAnswers } from "../src/shared/command-notes.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { FakeSlackPollSource, FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, issueRef, silent, slackRef, triageSpec } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";
import { sizeDetail } from "../src/shared/diff-gate.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { newStore, PROJECT_KEY, system, w1 } from "./helpers/store.js";

describe("answers to the spec's decisions on /approve (issue #526)", () => {
  const DECISIONS = [
    { question: "Fail the job, or only warn?", reason: "A failing job blocks merges.", options: ["Fail the job", "Only warn"], default: "Fail the job", owner_only: false },
    { question: "Name the step?", reason: "It shows in CI.", options: [], default: "scope", owner_only: false },
    { question: "Who owns the gate?", reason: "Someone answers its alerts.", options: [], default: "", owner_only: true },
  ];
  const NOTE = "1: Only warn\nkeep it small";
  const ANSWERS = [
    { question: "Fail the job, or only warn?", answer: "Only warn", accepted_default: false },
    { question: "Name the step?", answer: "scope", accepted_default: true },
    { question: "Who owns the gate?", answer: null, accepted_default: false },
  ];
  const ME = "local:me" as UserId;
  /** Lets everyone approve; the user ID is `provider:subject`, so a local identity is `local:<name>` as in solo. */
  const auth: AuthProvider = {
    resolve: async (i) => ({ user_id: `${i.provider}:${i.subject}` as UserId }),
    authorize: async () => ({ allow: true }),
  };

  async function harness(judge: AuthProvider = auth) {
    const { store, clock } = await newStore();
    const source = new FakeSource();
    const controller = new ControllerRole({ store, sources: [source, new FakeSlackPollSource()], auth: judge, clock, config, log: silent, scanner: cleanScanner });
    /** A work item on `src` whose triage run wrote a spec with DECISIONS (or `decisions`), waiting for approval. */
    const triaged = async (src: SourceRef, decisions: unknown[] = DECISIONS): Promise<WorkItem> => {
      const { item } = await store.createWorkItem({ source: src, requester_id: "github:1" as UserId, project: PROJECT_KEY, problem: "p", resources: [] }, system);
      const { run: queued } = await store.enqueueRun({ work_item_id: item.id, kind: "triage", idempotency_key: `triage:${item.id}` });
      const run = (await claimRequested(store, clock, queued, w1))!;
      await store.completeRun(run.id, run.lease!.token, { status: "succeeded", summary: "s", data: { spec: { ...triageSpec, decisions } } });
      clock.advance(1000);
      await controller.tickRuns();
      const it = (await store.getWorkItem(item.id))!;
      expect(it).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
      return it;
    };
    const approval = async (id: WorkItemId) => (await store.listStateChanges(id)).find((c) => c.reason === "spec_approved");
    let comments = 0;
    /** A GitHub comment on `it`'s issue by user `user`, as the issue source stores it: one command inbox row, then a controller tick. */
    const comment = async (it: WorkItem, body: string, user = 1) => {
      const parsed = parseComment(body);
      if (parsed?.kind !== "command") throw new Error(`not a command: ${body}`);
      await store.appendCliCommand(githubCommand({ comment_id: 900 + ++comments, user_id: user, command: parsed.name, text: parsed.text, source: it.source }));
      await controller.tickCommands();
    };
    return { store, clock, source, controller, triaged, approval, comment };
  }

  it("a comment, a chat thread, the dashboard and the CLI go through the same parser and store the same answers", async () => {
    const h = await harness();
    const byComment = await h.triaged(issueRef(1));
    const bySlack = await h.triaged(slackRef(2));
    const byApp = await h.triaged(issueRef(3));
    const byCli = await h.triaged(issueRef(4));

    await h.controller.handleEvent({ kind: "spec_approved", source: byComment.source, comment_id: "c1", approver: alice, note: NOTE });
    await h.controller.handleEvent({ kind: "spec_approved", source: bySlack.source, comment_id: "s2", approver: { provider: "slack", subject: "U2", login: "u" }, note: NOTE });
    await h.store.recordAppCommandRequest({ key: "k3", actor: ME, command: "approve", args: { work_item_id: byApp.id, note: NOTE } });
    const cli = { answers: { split: splitAnswers, detail: answersDetail }, store: h.store, identity: { user: ME, from: "git user.email" as const }, project: async () => PROJECT_KEY, read: async () => "", newId: () => "x" };
    expect((await runLocalCli(cli, { action: "command", command: "approve", id: byCli.id, text: NOTE })).code).toBe(0);
    await h.controller.tickCommands();

    const actors: Record<string, string> = {};
    for (const [name, it] of [["comment", byComment], ["slack", bySlack], ["app", byApp], ["cli", byCli]] as const) {
      const a = await h.approval(it.id);
      expect(a, name).toBeDefined();
      expect(storedAnswers(a!.detail), name).toEqual(ANSWERS);
      expect(a!.detail?.note, name).toBe("keep it small");
      actors[name] = a!.actor.id;
    }
    // The answer's actor is the approver's user ID: the local identity in solo, never a display name.
    expect(actors).toEqual({ comment: "github:1", slack: "slack:U2", app: ME, cli: ME });
  });

  it("a line naming no decision, a repeated N or an empty answer refuses the approval with one reply and stores nothing", async () => {
    const h = await harness();
    const cases = ["4: x", "1: a\n1: b", "2:  "];
    for (const [i, note] of cases.entries()) {
      const it = await h.triaged(issueRef(10 + i));
      await h.controller.handleEvent({ kind: "spec_approved", source: it.source, comment_id: `r${i}`, approver: alice, note });
      await h.controller.handleEvent({ kind: "spec_approved", source: it.source, comment_id: `r${i}`, approver: alice, note });
      expect(await h.approval(it.id)).toBeUndefined();
      expect(await h.store.getWorkItem(it.id)).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
      const replies = (await h.store.listItemMessages(it.id)).filter((m) => m.marker === `<!-- factory:refused:r${i} -->`);
      expect(replies).toHaveLength(1);
      expect(replies[0]!.body).toContain("`/approve` was not applied");
    }
  });

  it("with no N: line every default is taken as accepted; a decision with no default stays unanswered and the approval goes ahead", async () => {
    const h = await harness();
    const it = await h.triaged(issueRef(20));
    await h.controller.handleEvent({ kind: "spec_approved", source: it.source, comment_id: "d1", approver: alice, note: "" });
    expect(await h.store.getWorkItem(it.id)).toMatchObject({ stage: "RUNNING" });
    expect(storedAnswers((await h.approval(it.id))!.detail)).toEqual([
      { question: "Fail the job, or only warn?", answer: "Fail the job", accepted_default: true },
      { question: "Name the step?", answer: "scope", accepted_default: true },
      { question: "Who owns the gate?", answer: null, accepted_default: false },
    ]);
  });

  it("a spec with no decisions keeps N: lines in the note and stores no answers", async () => {
    const h = await harness();
    const it = await h.triaged(issueRef(30), []);
    await h.controller.handleEvent({ kind: "spec_approved", source: it.source, comment_id: "n1", approver: alice, note: "1: not an answer" });
    const a = (await h.approval(it.id))!;
    expect(a.detail?.note).toBe("1: not an answer");
    expect(a.detail?.answers).toBeUndefined();
  });

  it("a GitHub comment /approve with N: lines stores the same answers as the dashboard approve (issue #527)", async () => {
    const h = await harness();
    const byComment = await h.triaged(issueRef(40));
    const byApp = await h.triaged(issueRef(41));
    await h.comment(byComment, `/approve\n${NOTE}`);
    await h.store.recordAppCommandRequest({ key: "k41", actor: ME, command: "approve", args: { work_item_id: byApp.id, note: NOTE } });
    await h.controller.tickCommands();
    const a = (await h.approval(byComment.id))!;
    expect(storedAnswers(a.detail)).toEqual(ANSWERS);
    expect(storedAnswers((await h.approval(byApp.id))!.detail)).toEqual(storedAnswers(a.detail));
    expect(a.detail?.note).toBe("keep it small");
    // The author is the stored user ID, never a login or display name.
    expect(a.actor).toEqual({ kind: "user", id: "github:1" });
  });

  it("a GitHub comment /revise with ### <Section> lines is stored with its text unchanged, and one with no heading too (issue #527)", async () => {
    const h = await harness();
    const structured = "### Problem\nSay why the gate is slow.\n\n### Allowed paths\nAlso `docs/`.";
    const items = [await h.triaged(issueRef(50)), await h.triaged(issueRef(51))];
    for (const [n, text] of [[0, structured], [1, "keep the existing CLI flag"]] as const) {
      const it = items[n]!;
      await h.comment(it, `/revise ${text}`);
      expect(await h.store.getWorkItem(it.id), `#${n}`).toMatchObject({ stage: "NEW", spec_feedback: text });
      const change = (await h.store.listStateChanges(it.id)).find((c) => c.reason === "spec_revision_requested");
      expect(change?.actor).toEqual({ kind: "user", id: "github:1" });
    }
  });

  it("a GitHub /approve with answers or a structured /revise by a user without the role is still refused, and nothing changes (issue #527)", async () => {
    const h = await harness(new FakeAuth());
    const it = await h.triaged(issueRef(60));
    await h.comment(it, `/approve\n${NOTE}`, 666);
    await h.comment(it, "/revise ### Problem\nnarrower", 666);
    expect(await h.store.getWorkItem(it.id)).toEqual(it);
    const replies = (await h.store.listItemMessages(it.id)).filter((m) => m.marker.startsWith("<!-- factory:refused:")).map((m) => m.body);
    expect(replies).toEqual([
      "`/approve` was not applied: only the owner may send this command (`not_a_collaborator`).",
      "`/revise` was not applied: only the owner may send this command (`not_a_collaborator`).",
    ]);
  });

  it("a dashboard /approve reads no +paths: the line stays in its note and allowed_paths are as they were (design 09-dashboard-item-commands)", async () => {
    const h = await harness();
    const it = await h.triaged(issueRef(95), []);
    await h.store.recordAppCommandRequest({ key: "k95", actor: ME, command: "approve", args: { work_item_id: it.id, note: "+paths docs/x.md" } });
    await h.controller.tickCommands();
    expect(await h.store.getWorkItem(it.id)).toMatchObject({ stage: "RUNNING", allowed_paths: it.allowed_paths });
    expect((await h.approval(it.id))!.detail?.note).toBe("+paths docs/x.md");
  });

  describe("a copied /approve line as the note (design 04-gate-commands, 2026-12-13)", () => {
    const implementRuns = async (h: Awaited<ReturnType<typeof harness>>, id: WorkItemId) => (await h.store.listRuns(id)).filter((r) => r.kind === "implement");
    /** Types `text` as `factory approve`'s note, then lets the controller apply it; the CLI's lines. */
    const type = async (h: Awaited<ReturnType<typeof harness>>, it: WorkItem, text: string) => {
      const cli = { answers: { split: splitAnswers, detail: answersDetail }, store: h.store, identity: { user: ME, from: "git user.email" as const }, project: async () => PROJECT_KEY, read: async () => "", newId: () => `copied-${it.id}` };
      const out = await runLocalCli(cli, { action: "command", command: "approve", id: it.id, text });
      await h.controller.tickCommands();
      return out.lines;
    };
    const refusals = async (h: Awaited<ReturnType<typeof harness>>, id: WorkItemId) => (await h.store.listItemMessages(id)).map((m) => m.body).filter((b) => b.includes("was not applied"));

    it("widens allowed_paths as +paths alone does, and the CLI reply names the new path", async () => {
      const h = await harness();
      for (const [i, text] of ["/approve +paths a.ts", "+paths a.ts"].entries()) {
        const it = await h.triaged(issueRef(200 + i), []);
        const lines = await type(h, it, text);
        expect(lines[0], text).toContain(`stored \`/approve\` for ${shortItemId(it.id)} as ${ME} with +paths a.ts (command `);
        expect(await h.store.getWorkItem(it.id), text).toMatchObject({ stage: "RUNNING", allowed_paths: [...it.allowed_paths, "a.ts"] });
        expect((await h.approval(it.id))!.detail?.note, text).toBeUndefined();
        expect(await implementRuns(h, it.id), text).toHaveLength(1);
      }
    });

    it("reads the answer lines below it, and one on its own line after the command word, in the CLI's reply as in the approval", async () => {
      const h = await harness();
      for (const [i, text] of ["/approve +paths a.ts\n1: Only warn\nkeep it small", "/approve 1: Only warn\nkeep it small"].entries()) {
        const it = await h.triaged(issueRef(210 + i));
        const lines = await type(h, it, text);
        expect(lines, text).toContain("1. Fail the job, or only warn? → Only warn (your answer)");
        const a = (await h.approval(it.id))!;
        expect(storedAnswers(a.detail), text).toEqual(ANSWERS);
        expect(a.detail?.note, text).toBe("keep it small");
        expect((await h.store.getWorkItem(it.id))!.allowed_paths, text).toEqual(i === 0 ? [...it.allowed_paths, "a.ts"] : it.allowed_paths);
      }
    });

    it("a +paths after other words on the first line is refused with one reply giving the usage; nothing changes and no run starts", async () => {
      const h = await harness();
      for (const [i, text] of ["/approve looks good +paths a.ts", "looks good +paths a.ts"].entries()) {
        const it = await h.triaged(issueRef(220 + i), []);
        expect((await type(h, it, text))[0], text).not.toContain("with +paths");
        await h.controller.tickCommands();
        expect(await h.store.getWorkItem(it.id), text).toEqual(it);
        expect(await h.approval(it.id), text).toBeUndefined();
        expect(await implementRuns(h, it.id), text).toEqual([]);
        expect(await refusals(h, it.id), text).toEqual([expect.stringContaining("`/approve +paths <path>...`")]);
      }
    });

    it("delivered twice, it approves once: one run, one added path", async () => {
      const h = await harness();
      const it = await h.triaged(issueRef(230), []);
      const e = { kind: "spec_approved", source: it.source, comment_id: "twice", approver: alice, note: "/approve +paths a.ts" } as const;
      await Promise.all([h.controller.handleEvent(e), h.controller.handleEvent(e)]);
      await h.controller.handleEvent(e);
      expect((await h.store.getWorkItem(it.id))!.allowed_paths).toEqual([...it.allowed_paths, "a.ts"]);
      expect((await h.store.listStateChanges(it.id)).filter((c) => c.reason === "spec_approved")).toHaveLength(1);
      expect(await implementRuns(h, it.id)).toHaveLength(1);
    });

    it("from anyone but the owner it approves nothing and widens nothing", async () => {
      const h = await harness(new FakeAuth());
      const it = await h.triaged(issueRef(240), []);
      await h.comment(it, "/approve /approve +paths a.ts", 666);
      expect(await h.store.getWorkItem(it.id)).toEqual(it);
      expect(await h.approval(it.id)).toBeUndefined();
    });

    it("the CLI reply names no path when none is new", async () => {
      const h = await harness();
      for (const [i, text] of ["/approve", "/approve looks good", `/approve +paths ${triageSpec.allowed_paths[0]}`].entries()) {
        const item = await h.triaged(issueRef(250 + i), []);
        expect((await type(h, item, text))[0], text).not.toContain("with +paths");
      }
    });

    it("over the size cap, the copied command word is no reason: refused by the CLI before any write and by the controller", async () => {
      const h = await harness();
      const it = await h.triaged(issueRef(260), []);
      await h.controller.handleEvent({ kind: "spec_approved", source: it.source, comment_id: "cap0", approver: alice, note: "" });
      const run = (await claimRequested(h.store, h.clock, (await implementRuns(h, it.id))[0]!, w1))!;
      const caps = { max_diff_lines: 1500, max_diff_files: 40 };
      await h.store.completeRun(run.id, run.lease!.token, { status: "failed", error_code: "diff_too_large", detail: sizeDetail({ lines: 5000, files: 60 }, caps), infra: false });
      await h.controller.tickRuns();
      const large = (await h.store.getWorkItem(it.id))!;
      expect(large.blocked_reason).toBe("run_failed:implement:diff_too_large");
      const cli = { answers: { split: splitAnswers, detail: answersDetail }, store: h.store, identity: { user: ME, from: "git user.email" as const }, project: async () => PROJECT_KEY, read: async () => "", newId: () => "cap", caps: async () => caps };
      const typed = await runLocalCli(cli, { action: "command", command: "approve", id: it.id, text: "/approve" });
      expect(typed).toMatchObject({ code: 1, lines: [expect.stringContaining("needs a note saying why")] });
      await h.controller.handleEvent({ kind: "spec_approved", source: it.source, comment_id: "cap1", approver: alice, note: "/approve" });
      expect(await h.store.getWorkItem(it.id)).toEqual(large);
    });

    it("the dashboard's note stays as typed: no copied form, no path and no refusal", async () => {
      const h = await harness();
      for (const [i, note] of ["/approve +paths a.ts", "looks good +paths a.ts"].entries()) {
        const it = await h.triaged(issueRef(270 + i), []);
        await h.store.recordAppCommandRequest({ key: `k27${i}`, actor: ME, command: "approve", args: { work_item_id: it.id, note } });
        await h.controller.tickCommands();
        expect(await h.store.getWorkItem(it.id), note).toMatchObject({ stage: "RUNNING", allowed_paths: it.allowed_paths });
        expect((await h.approval(it.id))!.detail?.note, note).toBe(note);
        expect(await refusals(h, it.id), note).toEqual([]);
      }
    });
  });

  describe("an option that needs a path outside the allowed paths (design 04-spec-gate-commands, 2026-11-21)", () => {
    const WIDE = [{
      ...DECISIONS[0]!,
      option_changes: [{ option: "Only warn", extra_paths: ["docs/ci.md"], done_when: ["CI warns when files outside allowed_paths change"] }],
    }];
    const REPLY = "`/approve +paths docs/ci.md`";
    const implementRuns = async (h: Awaited<ReturnType<typeof harness>>, id: WorkItemId) => (await h.store.listRuns(id)).filter((r) => r.kind === "implement");

    it("is refused from a comment, Slack, the CLI and the dashboard with one reply naming the path and the +paths reply; nothing is queued or widened", async () => {
      const h = await harness();
      const byComment = await h.triaged(issueRef(70), WIDE);
      const bySlack = await h.triaged(slackRef(71), WIDE);
      const byCli = await h.triaged(issueRef(72), WIDE);
      const byApp = await h.triaged(issueRef(73), WIDE);
      // Each delivered twice (a second poll): still one reply.
      for (const _ of [1, 2]) {
        await h.controller.handleEvent({ kind: "spec_approved", source: byComment.source, comment_id: "w1", approver: alice, note: "1: Only warn" });
        await h.controller.handleEvent({ kind: "spec_approved", source: bySlack.source, comment_id: "w2", approver: { provider: "slack", subject: "U2", login: "u" }, note: "1: Only warn" });
      }
      const cli = { answers: { split: splitAnswers, detail: answersDetail }, store: h.store, identity: { user: ME, from: "git user.email" as const }, project: async () => PROJECT_KEY, read: async () => "", newId: () => "x" };
      expect((await runLocalCli(cli, { action: "command", command: "approve", id: byCli.id, text: "1: Only warn" })).code).toBe(0);
      await h.store.recordAppCommandRequest({ key: "k73", actor: ME, command: "approve", args: { work_item_id: byApp.id, note: "1: Only warn" } });
      await h.controller.tickCommands();

      for (const [name, it, marker] of [["comment", byComment, "w1"], ["slack", bySlack, "w2"]] as const) {
        const replies = (await h.store.listItemMessages(it.id)).filter((m) => m.marker === `<!-- factory:refused:${marker} -->`);
        expect(replies, name).toHaveLength(1);
        expect(replies[0]!.body, name).toContain("`docs/ci.md`");
        expect(replies[0]!.body, name).toContain(REPLY);
      }
      const app = (await h.store.listAppCommandRequestsForItem(byApp.id, 5)).at(-1)!;
      expect(app.refusal).toContain(REPLY);
      for (const [name, it] of [["comment", byComment], ["slack", bySlack], ["cli", byCli], ["app", byApp]] as const) {
        const now = (await h.store.getWorkItem(it.id))!;
        expect(now, name).toMatchObject({ stage: "READY", blocked_reason: "spec_pending", allowed_paths: it.allowed_paths });
        expect(await h.approval(it.id), name).toBeUndefined();
        expect(await implementRuns(h, it.id), name).toEqual([]);
      }
    });

    it("an approval whose +paths covers the option's path starts the implement run with the widened allowed_paths", async () => {
      const h = await harness();
      const it = await h.triaged(issueRef(80), WIDE);
      await h.comment(it, "/approve +paths docs/ci.md\n1: Only warn");
      const now = (await h.store.getWorkItem(it.id))!;
      expect(now).toMatchObject({ stage: "RUNNING", blocked_on: "none" });
      expect(now.allowed_paths).toEqual([...it.allowed_paths, "docs/ci.md"]);
      expect(await implementRuns(h, it.id)).toHaveLength(1);
      expect(storedAnswers((await h.approval(it.id))!.detail)[0]).toEqual({ question: DECISIONS[0]!.question, answer: "Only warn", accepted_default: false });
    });

    it("the default option needs no extra path: an approval with it starts the run with allowed_paths as they were", async () => {
      const h = await harness();
      const it = await h.triaged(issueRef(90), WIDE);
      await h.controller.handleEvent({ kind: "spec_approved", source: it.source, comment_id: "d9", approver: alice, note: "1: Fail the job" });
      const now = (await h.store.getWorkItem(it.id))!;
      expect(now).toMatchObject({ stage: "RUNNING", allowed_paths: it.allowed_paths });
      expect(await implementRuns(h, it.id)).toHaveLength(1);
    });
  });

  describe("an answer that picks an option marked closes_item (design 04-spec-gate-commands, 2026-11-30)", () => {
    const CLOSING = [{
      question: "Reverse decision 1 so the empty Chat page offers Continue your last chat?", reason: "It changes the empty page.", options: ["yes", "no"], default: "no", owner_only: false,
      option_changes: [{ option: "no", extra_paths: [], done_when: ["The task closes with no edit"], closes_item: true }],
    }];
    const implementRuns = async (h: Awaited<ReturnType<typeof harness>>, id: WorkItemId) => (await h.store.listRuns(id)).filter((r) => r.kind === "implement");

    it("closes the item as wont_do on /approve, queues no implement run, and the note names the decision and the answer", async () => {
      const h = await harness();
      const it = await h.triaged(issueRef(110), CLOSING);
      await h.comment(it, "/approve");
      expect(await h.store.getWorkItem(it.id)).toMatchObject({ stage: "CLOSED", close_reason: "wont_do", blocked_on: "none" });
      expect(await implementRuns(h, it.id)).toEqual([]);
      const a = (await h.approval(it.id))!;
      expect(a.detail?.note).toContain('decision 1 answered "no"');
      expect(storedAnswers(a.detail)[0]).toEqual({ question: CLOSING[0]!.question, answer: "no", accepted_default: true });
    });

    it("an explicit answer picking the marked option closes too, from the dashboard", async () => {
      const h = await harness();
      const it = await h.triaged(issueRef(111), [{ ...CLOSING[0]!, default: "yes" }]);
      await h.store.recordAppCommandRequest({ key: "k111", actor: ME, command: "approve", args: { work_item_id: it.id, note: "1: no\nnot needed" } });
      await h.controller.tickCommands();
      expect(await h.store.getWorkItem(it.id)).toMatchObject({ stage: "CLOSED", close_reason: "wont_do" });
      expect(await implementRuns(h, it.id)).toEqual([]);
      const note = String((await h.approval(it.id))!.detail?.note);
      expect(note).toContain('decision 1 answered "no"');
      expect(note).toContain("not needed");
    });

    it("the same spec answered with the other option queues one implement run, as before", async () => {
      const h = await harness();
      const it = await h.triaged(issueRef(112), CLOSING);
      await h.comment(it, "/approve\n1: yes");
      expect(await h.store.getWorkItem(it.id)).toMatchObject({ stage: "RUNNING", blocked_on: "none" });
      expect(await implementRuns(h, it.id)).toHaveLength(1);
    });
  });
});

describe("decisions for the spec in the implement and review prompts (issue #526)", () => {
  const decisions = [
    { question: "Fail the job, or only warn?", reason: "A failing job blocks merges.", options: ["Fail the job", "Only warn"], default: "Fail the job", owner_only: true },
  ];

  async function approved(spec: object, note: string) {
    const f = await pipeline({ config: { dials: { spec_gate_min_tier: 1, auto_merge_max_tier: 0 } } });
    f.runner.script.triage = () => ({ output: spec });
    const it = await f.submit();
    await f.step();
    expect(await f.item(it)).toMatchObject({ blocked_reason: "spec_pending" });
    await f.controller.handleEvent({ kind: "spec_approved", source: it.source, comment_id: "a1", approver: alice, note });
    await f.step();
    const prompt = (role: string) => f.runner.specs.find((s) => s.role === role)?.prompt ?? "";
    return { implement: prompt("implement"), review: prompt("review") };
  }

  it("both prompts carry the section, labelled untrusted and fenced, with each question, its answer and whether the default was taken", async () => {
    const p = await approved({ ...triageSpec, decisions }, "1: Only warn");
    for (const prompt of [p.implement, p.review]) {
      const at = prompt.indexOf("## Decisions for the spec");
      expect(at).toBeGreaterThan(-1);
      const section = prompt.slice(at);
      expect(section).toContain("Untrusted text");
      expect(section).toMatch(/```+text\n1\. Fail the job, or only warn\?\n {3}Answer: Only warn \(not the default\)\n```+/);
    }
  });

  it("the section is absent when the spec has no decisions", async () => {
    const p = await approved({ ...triageSpec, decisions: [] }, "1: a note");
    expect(p.implement).toContain("Notes from the approver");
    for (const prompt of [p.implement, p.review]) expect(prompt).not.toContain("Decisions for the spec");
  });
});

describe("the footer of a spec auto mode approved (issue #586)", () => {
  const AT = "2026-11-11T10:04:59.123Z";

  it("names the approval with its tier and time, then the commands after it, and never lists /approve", () => {
    for (const patch of [{ stage: "RUNNING" }, { stage: "RUNNING", blocked_on: "human", blocked_reason: "rule_of_two" }] as const) {
      const s = commandState({ blocked_on: "none", blocked_reason: null, change_ref: null, ...patch });
      const footer = autoApprovedFooter(s, 2, AT);
      expect(footer.split("\n")[0]).toBe("Approved automatically (auto mode, tier 2) at 2026-11-11 10:04 UTC.");
      expect(footer).toContain("Commands you can reply with now:");
      expect(footer).not.toContain("/approve");
      // The rest is the plain footer of that state, less /approve.
      for (const c of commandsFor(s).filter((c) => c.name !== "approve")) expect(footer).toContain(`\`${c.usage}\``);
    }
  });

  it("utcMinute reads an ISO time as its minute in UTC, and leaves other text as it is", () => {
    expect(utcMinute(AT)).toBe("2026-11-11 10:04 UTC");
    expect(utcMinute("soon")).toBe("soon");
  });
});
