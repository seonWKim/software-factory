import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { refusalText } from "../src/shared/commands.js";
import { refusalReply } from "../src/shared/owner-refusal.js";
import { MERGE_RETURNED } from "../src/core/request-transition.js";
import { MERGE_QUEUED, MERGE_REQUESTED } from "../src/shared/phase.js";
import type { WorkItem } from "../src/shared/types.js";
import { type UiDeps, respond } from "../src/ui/server.js";
import { cleanScanner, issueRef } from "./helpers/fakes/config.js";
import { HOST, OTHER, OWNER, READY, SPEC_PENDING, harness, localRef, pageWith } from "./helpers/ui-approve-merge-harness.js";

describe("Merge is answered while the request is handled; the controller queues it", () => {
  /** The item API's Merge button for the owner: its reason reads "Merging…" while a Merge request waits. */
  const button = async (h: Awaited<ReturnType<typeof harness>>, it: WorkItem) => {
    const r = await respond(pageWith(h, cleanScanner), { method: "GET", url: `/api/v1/items/${encodeURIComponent(it.id)}`, host: HOST });
    return (JSON.parse(r.body) as { item: { merge: { enabled: boolean; reason: string | null } } }).item.merge;
  };

  it("a mergeable local item: Merging… before any tick, nothing written; the controller's pass enters the merge queue, which checks it", async () => {
    const h = await harness();
    const it1 = await h.itemIn(localRef(1), READY);
    const r = await h.post(it1, { command: "merge" });

    expect(r).toMatchObject({ outcome: "queued", refusal: null, state: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", label: "Merging…" } });
    expect(await h.state(it1)).toEqual({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    expect(await h.reasons(it1)).toEqual([]);
    expect(await h.runs(it1)).toEqual([]);
    expect(h.roles.asked).toEqual(["approve_merge"]);
    // A poll before the controller's pass reads its place in line, not "Merge".
    expect(await button(h, it1)).toEqual({ enabled: false, reason: "Merge queued (position 1)" });

    await h.controller.tickCommands();
    // In the queue: merge_queued, and its merged result is checked by a merge-check run.
    expect(await h.reasons(it1)).toContain(MERGE_REQUESTED);
    expect(await h.state(it1)).toEqual({ stage: "REVIEW", blocked_on: "ci", blocked_reason: MERGE_QUEUED });
    expect(await h.runs(it1)).toEqual([{ kind: "merge-check", status: "queued" }]);
    expect(await h.request(r.seq)).toMatchObject({ refusal: null });
    expect((await h.request(r.seq))!.handled_at).not.toBeNull();
    expect(await button(h, it1)).toEqual({ enabled: false, reason: "Checking build" });
  });

  it("an item with a PR: Merging… before any tick, nothing written; the controller asks the forge, and the merge closes it", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), { ...READY, change_ref: "42" }, "h1");
    const r = await h.post(it1, { command: "merge" });

    expect(r).toMatchObject({ outcome: "queued", refusal: null, state: { blocked_reason: "merge_pending", label: "Merging…" } });
    expect(await h.state(it1)).toEqual({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    expect(await h.reasons(it1)).toEqual([]);
    expect(await button(h, it1)).toEqual({ enabled: false, reason: "Merge queued (position 1)" });

    await h.controller.tickCommands();
    await h.controller.tickOutbox();
    // The forge merges in one call: the item has no queue to wait in, so it never leaves merge_pending before it closes.
    expect(await h.reasons(it1)).not.toContain(MERGE_REQUESTED);
    expect(h.forge.mergeCalls).toEqual([{ pr: 42, head_sha: "h1", method: "merge" }]);
    expect(await h.store.getWorkItem(it1.id)).toMatchObject({ stage: "CLOSED", close_reason: "completed", merge_sha: "merge-42" });
  });

  it("two Merge requests leave one pending merge: the second is answered Merging… as done, and the controller queues the item once", async () => {
    const h = await harness();
    const it1 = await h.itemIn(localRef(1), READY);
    const first = await h.post(it1, { command: "merge" });
    const second = await h.post(it1, { command: "merge" });

    expect(second).toMatchObject({ outcome: "already_done", refusal: null, state: { blocked_reason: "merge_pending", label: "Merging…" } });
    expect(await h.request(second.seq)).toMatchObject({ refusal: null });
    expect((await h.request(first.seq))!.handled_at).toBeNull();
    await h.controller.tickCommands();
    await h.controller.tickCommands();

    expect((await h.reasons(it1)).filter((x) => x === MERGE_REQUESTED)).toHaveLength(1);
    expect(await h.runs(it1)).toEqual([{ kind: "merge-check", status: "queued" }]);
    expect(await h.posted(it1)).toEqual([]);
    // A Merge after the controller queued the item is done already too.
    const third = await h.post(it1, { command: "merge" });
    expect(third).toMatchObject({ outcome: "already_done", refusal: null, state: { label: "Merging…" } });
  });

  it("the controller queues once when both requests reach it (no request path ran)", async () => {
    const h = await harness();
    const it1 = await h.itemIn(localRef(1), READY);
    for (const key of ["k1", "k2"]) await h.store.recordAppCommandRequest({ key, actor: OWNER, command: "merge", args: { work_item_id: it1.id } });
    await h.controller.tickCommands();

    expect((await h.reasons(it1)).filter((x) => x === MERGE_REQUESTED)).toHaveLength(1);
    expect(await h.runs(it1)).toEqual([{ kind: "merge-check", status: "queued" }]);
    expect(await h.posted(it1)).toEqual([]);
  });

  it("a conflict found by the controller returns the item to merge_pending with its reason", async () => {
    const h = await harness();
    const it1 = await h.itemIn(localRef(1), READY);
    h.sandbox.clashes = ["src/a.ts"];
    const r = await h.post(it1, { command: "merge" });
    expect(r).toMatchObject({ outcome: "queued", state: { label: "Merging…" } });
    await h.controller.tickCommands();

    expect(await h.state(it1)).toEqual({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    const back = (await h.store.listStateChanges(it1.id)).find((c) => c.reason === MERGE_RETURNED);
    expect(back!.detail!.refusal).toContain("`src/a.ts`");
    expect((await h.request(r.seq))!.refusal).toContain("does not merge cleanly");
    // Handled: the button offers Merge again.
    expect(await button(h, it1)).toEqual({ enabled: true, reason: null });
  });

  it("the forge's refusal leaves a PR item at merge_pending and posts why; the button no longer reads Merge queued", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), { ...READY, change_ref: "42" }, "h1");
    h.forge.prHeads[42] = "h2";
    await h.post(it1, { command: "merge" });
    await h.controller.tickCommands();
    await h.controller.tickOutbox();

    expect(await h.state(it1)).toEqual({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    expect(await h.reasons(it1)).toEqual([]);
    expect((await h.posted(it1)).join("\n")).toContain("head moved");
    expect((await button(h, it1)).reason).not.toMatch(/^Merge queued/);
  });

  it("a refused Merge (not waiting) stores nothing, answers with the controller's words, and the controller posts nothing", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), SPEC_PENDING);
    const r = await h.post(it1, { command: "merge" });

    expect(r.outcome).toBe("refused");
    expect(r.refusal).toMatch(/^`merge` was not applied: .* is not waiting for a merge/);
    expect(r.state).toMatchObject({ blocked_reason: "spec_pending", label: null });
    expect(await h.reasons(it1)).toEqual([]);
    expect(await h.request(r.seq)).toMatchObject({ refusal: r.refusal });
    await h.controller.tickCommands();
    expect(await h.reasons(it1)).toEqual([]);
    expect(await h.posted(it1)).toEqual([]);
  });

  it("the owner check runs first: a viewer without approve_merge gets the refusal wording and nothing is queued", async () => {
    const h = await harness();
    const it1 = await h.itemIn(localRef(1), READY);
    const r = await h.post(it1, { command: "merge" }, OTHER);

    expect(h.roles.asked).toEqual(["approve_merge"]);
    expect(r).toMatchObject({ outcome: "refused", refusal: refusalText("merge", refusalReply("no_role")), state: { blocked_reason: "merge_pending", label: null } });
    await h.controller.tickCommands();
    expect(await h.reasons(it1)).toEqual([]);
    expect(await h.runs(it1)).toEqual([]);
  });
});
