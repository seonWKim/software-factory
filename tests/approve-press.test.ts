// The owner's press never does nothing in silence (design 09-dashboard-item-commands, 2026-12-12): an Approve on an
// item that still waits for a person is applied or refused in words, never answered "already done" because the change
// that held the item is itself an approval (auto mode's, or an agent session's).

import { describe, expect, it } from "vitest";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";
import { runLocalCli } from "../src/core/local-cli-run.js";
import { MERGE_REQUESTED } from "../src/shared/phase.js";
import type { UserId, WorkItem, WorkItemId, WorkItemPatch } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import { type UiDeps, respond } from "../src/ui/server.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { ME, autoFactory } from "./helpers/classifier.js";
import { cleanScanner, issueRef } from "./helpers/fakes/config.js";
import { HOST, OWNER, type Reply, TOKEN, harness, localRef } from "./helpers/ui-approve-merge-harness.js";

type Factory = Awaited<ReturnType<typeof autoFactory>>;

/** The dashboard's Approve on `id`, as the page posts it. */
async function press(f: Factory, id: WorkItemId): Promise<Reply> {
  const clock = new FakeClock();
  const d: UiDeps = {
    store: f.store, scanner: cleanScanner, clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock),
    commands: { actor: ME as UserId, source: "environment", token: TOKEN, localMerge: true, allowed: async () => ({ allow: true }) },
  };
  const r = await respond(d, {
    method: "POST", url: `/api/v1/items/${id}/commands`, host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify({ command: "approve" }),
  });
  expect(r.status).toBe(202);
  return JSON.parse(r.body) as Reply;
}

/** An item auto mode approved and the Rule of Two held. */
async function held() {
  const f = await autoFactory();
  await f.mode("auto");
  const id = await f.create();
  await f.step();
  expect(await f.store.getWorkItem(id)).toMatchObject({ blocked_on: "human", blocked_reason: "rule_of_two" });
  return { f, id };
}
const kinds = async (f: Factory, id: WorkItemId) => (await f.store.listRuns(id)).map((r) => r.kind);

describe("Approve on a Rule of Two hold", { timeout: 60_000 }, () => {
  it("from the dashboard clears the hold at once and starts the held run, as the CLI's does; a second press is done already", async () => {
    const { f, id } = await held();
    const r = await press(f, id);
    expect(r).toMatchObject({ outcome: "applied", refusal: null, state: { stage: "RUNNING", blocked_on: "none", label: "Approved" } });
    expect(await press(f, id)).toMatchObject({ outcome: "already_done", refusal: null, state: { blocked_on: "none", label: "Approved" } });
    await f.controller.tickCommands();
    expect(await kinds(f, id)).toEqual(["triage", "implement"]);
    const approvals = (await f.changes(id)).filter((c) => c.reason === "rule_of_two_approved");
    expect(approvals.map((c) => c.actor)).toEqual([{ kind: "user", id: ME }]);
  });

  it("an agent session's approve still holds the run, and the owner's press after it starts it", async () => {
    const { f, id } = await held();
    await runLocalCli({
      answers: { split: splitAnswers, detail: answersDetail }, store: f.store, identity: { user: ME as UserId, from: "git user.email" },
      project: async () => f.project.key, read: async () => "", newId: () => "agent-1", write_origin: "agent",
    }, { action: "command", command: "approve", id, text: "" });
    await f.controller.tickCommands();
    expect(await f.store.getWorkItem(id)).toMatchObject({ blocked_on: "human", blocked_reason: "rule_of_two" });
    expect(await kinds(f, id)).toEqual(["triage"]);

    expect((await press(f, id)).outcome).toBe("applied");
    await f.controller.tickCommands();
    expect(await kinds(f, id)).toEqual(["triage", "implement"]);
  });
});

describe("Approve on every hold it is shown on", () => {
  const HOLDS: readonly [string, WorkItemPatch][] = [
    ["spec_pending", { stage: "READY" }], ["max_revisions", { stage: "READY" }], ["goal_question", { stage: "READY" }],
    ["floor_tier", { stage: "RUNNING" }], ["rule_of_two", { stage: "RUNNING" }], ["schedule_checkpoint", { stage: "NEW" }],
  ];
  it.each(HOLDS)("%s: never 'already done' while the item waits for a person, whatever change put it there", async (blocked_reason, patch) => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), { stage: "READY" });
    const set = await h.store.transition({
      id: it1.id, expected_version: it1.version, actor: { kind: "system", id: "system:auto" }, reason: "spec_approved", patch: { ...patch, blocked_on: "human", blocked_reason },
    });
    if (!set.ok) throw new Error("setup failed");
    const r = await h.post(set.item, { command: "approve" });
    expect(["applied", "refused", "queued"]).toContain(r.outcome);
    if (r.outcome === "refused") expect(r.refusal).toMatch(/was not applied: /);
    if (r.outcome === "applied") expect((await h.store.getWorkItem(it1.id))!.blocked_on).toBe("none");
  });
});

describe("the controller answers a command that changed nothing", () => {
  it("a command no rule refused and that left the item waiting for a person is refused in words, not marked done", async () => {
    const h = await harness();
    const it1 = await h.itemIn({ type: "slack", id: "c1:1", link: "https://example.com/1" } as WorkItem["source"], { stage: "RUNNING", blocked_on: "human", blocked_reason: "failed_implement" });
    // No adapter of this process serves the item's source, so its transitions are left out (TransitionsUnit.decide).
    const { request } = await h.store.recordAppCommandRequest({ key: "app:x", actor: OWNER, command: "reject", args: { work_item_id: it1.id, note: "no" } });
    await h.controller.tickCommands();
    expect(await h.state(it1)).toMatchObject({ blocked_on: "human" });
    expect((await h.request(request.seq))!.refusal).toContain("nothing changed and the item still waits for you");
  });
});

describe("Merge pressed twice", () => {
  it("says Merging… on both presses, also once the controller queued the first; the item's merge reads its progress", async () => {
    const h = await harness();
    const it1 = await h.itemIn(localRef(1), { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    const entered = await h.store.transition({
      id: it1.id, expected_version: it1.version, actor: { kind: "user", id: OWNER }, reason: MERGE_REQUESTED, patch: { blocked_on: "ci", blocked_reason: "merge_queued" },
    });
    if (!entered.ok) throw new Error("setup failed");
    expect(await h.post(it1, { command: "merge" })).toMatchObject({ outcome: "already_done", refusal: null, state: { label: "Merging…" } });
  });
});

describe("chat.held-result", () => {
  it("tells a confirmed write from one the controller refused, with its reason and no id", async () => {
    const h = await harness();
    const hold = async (key: string) => (await h.store.holdWrite({ key, command: "task add", args: ["x"], actor: OWNER, mode: "ask_all" })).write;
    const read = async (id: string) => {
      const r = await respond({ store: h.store, scanner: cleanScanner, clock: h.clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], h.clock) }, { method: "GET", url: `/api/v1/chat/held?id=${id}`, host: HOST });
      return { status: r.status, body: JSON.parse(r.body) as Record<string, unknown> };
    };
    const confirm = (id: string, actor: UserId) => h.store.appendCliCommand({ key: `chat-held:${id}`, actor, command: "held_write_confirm", args: { held: id }, write_origin: "human_command" });
    const w = await hold("k1");
    expect(await read(w.id)).toMatchObject({ status: 200, body: { state: "pending", reason: null } });
    await confirm(w.id, "local:other" as UserId);
    await h.controller.tickCommands();
    const refused = await read(w.id);
    expect(refused.body.state).toBe("refused");
    expect(refused.body.reason).toEqual(expect.stringMatching(/\w/));
    expect(refused.body.reason).not.toContain(w.id);

    expect((await read("hw_none")).status).toBe(404);
  });
});
