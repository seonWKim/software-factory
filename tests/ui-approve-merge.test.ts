import { describe, expect, it } from "vitest";
import { refusalText, specNotWaiting } from "../src/shared/commands.js";
import { refusalReply } from "../src/shared/owner-refusal.js";
import { APPROVED_RUN_QUEUED } from "../src/core/request-transition.js";
import { type UiDeps, respond } from "../src/ui/server.js";
import { issueRef } from "./helpers/fakes/config.js";
import { HOST, OTHER, OWNER, READY, SPEC_PENDING, TOKEN, harness, pageWith, type Reply } from "./helpers/ui-approve-merge-harness.js";

describe("Approve applies while the request is handled", () => {
  it("a spec at the gate is RUNNING with one spec_approved change before any controller pass; the response carries that state", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), SPEC_PENDING);
    const r = await h.post(it1, { command: "approve", note: "keep it small" });

    expect(await h.state(it1)).toEqual({ stage: "RUNNING", blocked_on: "none", blocked_reason: null });
    expect(await h.reasons(it1)).toEqual(["spec_approved"]);
    expect(r).toMatchObject({ outcome: "applied", refusal: null, state: { stage: "RUNNING", blocked_on: "none", blocked_reason: null, phase: "implementing", label: "Approved" } });
    const [approval] = (await h.store.listStateChanges(it1.id)).filter((c) => c.reason === "spec_approved");
    // The comment path's detail: the note, the request's seq, the spec decision's standing detail; the actor is the page's user.
    expect(approval!.actor).toEqual({ kind: "user", id: OWNER });
    expect(approval!.detail).toMatchObject({ note: "keep it small", app_request: r.seq, outcome: "approved" });
    // The run waits for the controller, whose transition queues it through the Rule of Two and budget holds.
    expect(await h.runs(it1)).toEqual([]);
    expect((await h.request(r.seq))!.handled_at).toBeNull();
  });

  it("the controller's next pass queues the run once, marks the request handled and posts nothing; a later pass changes nothing", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), SPEC_PENDING);
    const r = await h.post(it1, { command: "approve" });
    await h.controller.tickCommands();
    await h.controller.tickCommands();

    expect(await h.reasons(it1)).toEqual(["spec_approved", APPROVED_RUN_QUEUED]);
    expect(await h.runs(it1)).toEqual([{ kind: "implement", status: "queued" }]);
    const [run] = await h.store.listRuns(it1.id);
    expect(run!.idempotency_key).toContain(it1.id);
    expect(await h.request(r.seq)).toMatchObject({ refusal: null });
    expect((await h.request(r.seq))!.handled_at).not.toBeNull();
    expect(await h.posted(it1)).toEqual([]);
  });

  it("a double click leaves one spec_approved change: the second request is already done, not refused, and nothing is posted", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), SPEC_PENDING);
    const first = await h.post(it1, { command: "approve" });
    const second = await h.post(it1, { command: "approve" });
    await h.controller.tickCommands();

    expect(first.outcome).toBe("applied");
    expect(second).toMatchObject({ outcome: "already_done", refusal: null, state: { stage: "RUNNING" } });
    expect((await h.reasons(it1)).filter((x) => x === "spec_approved")).toHaveLength(1);
    expect(await h.runs(it1)).toEqual([{ kind: "implement", status: "queued" }]);
    expect(await h.request(second.seq)).toMatchObject({ refusal: null });
    expect(await h.posted(it1)).toEqual([]);
  });

  it("two requests handled at once (two workers) leave one spec_approved change", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), SPEC_PENDING);
    const both = await Promise.all([h.post(it1, { command: "approve" }), h.post(it1, { command: "approve" })]);

    expect(both.map((b) => b.outcome).sort()).toEqual(["already_done", "applied"]);
    expect((await h.reasons(it1)).filter((x) => x === "spec_approved")).toHaveLength(1);
  });

  it("a refused Approve stores no state change, answers with the controller's words, and the controller posts nothing", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), READY);
    const r = await h.post(it1, { command: "approve" });

    const words = refusalText("/approve", specNotWaiting("merge_pending"));
    expect(r).toMatchObject({ outcome: "refused", refusal: words, refusal_code: "spec_not_waiting", state: { stage: "REVIEW", blocked_reason: "merge_pending", label: null } });
    expect(await h.reasons(it1)).toEqual([]);
    expect(await h.request(r.seq)).toMatchObject({ refusal: words });
    await h.controller.tickCommands();
    expect(await h.reasons(it1)).toEqual([]);
    expect(await h.posted(it1)).toEqual([]);

    // The same request through the controller's path is refused with the same words.
    const viaController = await h.store.recordAppCommandRequest({ key: "k-controller", actor: OWNER, command: "approve", args: { work_item_id: it1.id } });
    await h.controller.tickCommands();
    expect((await h.request(viaController.request.seq))!.refusal).toBe(words);
  });

  it("the owner check runs before any write: a denied viewer gets the refusal wording and no state change", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), SPEC_PENDING);
    const r = await h.post(it1, { command: "approve" }, OTHER);

    expect(h.roles.asked).toEqual(["approve_spec"]);
    expect(r).toMatchObject({ outcome: "refused", refusal: refusalText("/approve", refusalReply("no_role")), state: { blocked_reason: "spec_pending" } });
    expect(await h.reasons(it1)).toEqual([]);
    await h.controller.tickCommands();
    expect(await h.reasons(it1)).toEqual([]);
    expect(await h.posted(it1)).toEqual([]);
  });

  it("on a floor block, Approve raises the tier and clears the block at once; the controller queues the implement run", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), { stage: "RUNNING" });
    const blocked = await h.store.transition({
      id: it1.id, expected_version: it1.version, actor: { kind: "system", id: "system:test" }, reason: "floor_blocked",
      patch: { blocked_on: "human", blocked_reason: "floor_tier" }, detail: { required_tier: 4 },
    });
    if (!blocked.ok) throw new Error("setup failed");
    const r = await h.post(blocked.item, { command: "approve" });

    expect(r).toMatchObject({ outcome: "applied", state: { stage: "RUNNING", blocked_on: "none", label: "Approved" } });
    expect(await h.store.getWorkItem(it1.id)).toMatchObject({ tier: 4, blocked_on: "none", blocked_reason: null });
    await h.controller.tickCommands();
    expect(await h.runs(it1)).toEqual([{ kind: "implement", status: "queued" }]);
    expect(await h.posted(it1)).toEqual([]);
  });

  it("a note the leak scanner flags is refused before any write", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), SPEC_PENDING);
    const leaky: UiDeps["scanner"] = { scan: async (channel) => ({ clean: false, findings: [{ rule: "aws_key", channel }] }) };
    const r = await respond(pageWith(h, leaky), {
      method: "POST", url: `/api/v1/items/${encodeURIComponent(it1.id)}/commands`, host: HOST, origin: `http://${HOST}`,
      contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify({ command: "approve", note: "a secret" }),
    });
    expect(JSON.parse(r.body)).toMatchObject({ outcome: "refused" });
    expect((await h.request((JSON.parse(r.body) as Reply).seq))!.refusal).toContain("the note was blocked by the leak scanner (`aws_key`)");
    expect(await h.reasons(it1)).toEqual([]);
  });
});
