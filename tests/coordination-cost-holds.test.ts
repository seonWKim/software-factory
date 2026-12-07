import { describe, expect, it } from "vitest";
import { statusOf } from "../src/shared/status-label.js";
import { alice, triageSpec } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";
import { PROJECT_KEY, issue } from "./helpers/store.js";
import { DepSource, setup } from "./helpers/coordination-setup.js";

const WORKER = "src/worker/runner.ts";

// claimRun stays here until wi_020d9b44dfad4de8af6e00ef00d7844e (Run scheduler records claim decisions) lands; only claimRun records claim decisions today.
// The tests below call f.claimRun from tests/helpers/coordination-setup.ts.

describe("coordination-cost holds (design §5, 2026-11-03)", () => {
  async function held() {
    const source = new DepSource();
    const f = await setup(source);
    for (let i = 1; i <= 6; i++) await f.store.recordConflicts({ project: PROJECT_KEY, paths: [WORKER], event_key: `e${i}` });
    const running = await f.item(92, { files_to_change: [WORKER] });
    const waiting = await f.item(7, { files_to_change: [WORKER] });
    expect((await f.claimRun())?.work_item_id).toBe(running);
    expect(await f.claimRun()).toBeNull();
    return { ...f, source, running, waiting };
  }

  it("the item's comment shows the hold reason; the status stays implementing and blocked_on none", async () => {
    const f = await held();
    await f.controller.tickCoordination();
    await f.controller.tickCoordination();
    const [run] = await f.queued(f.waiting);
    const comments = f.source.comments.filter((c) => c.marker === `<!-- factory:coordination-hold:${run!.id}:#92 -->`);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain(
      "waiting for #92 to merge: both change src/worker/runner.ts (conflicted 6 times), cost 4.0 > 2.5",
    );
    expect(comments[0]!.body).toContain("`/approve`");
    const it0 = await f.get(f.waiting);
    expect(it0).toMatchObject({ stage: "RUNNING", blocked_on: "none" });
    expect(statusOf(it0)).toBe("implementing");
  });

  it("/approve on an item held only by cost: recorded with the approver's user ID, and the run is claimed next", async () => {
    const f = await held();
    await f.controller.handleEvent({ kind: "spec_approved", source: issue(7).source, comment_id: "601", approver: alice, note: "" });
    expect(f.source.comments.some((c) => c.marker === "<!-- factory:refused:601 -->")).toBe(false);
    expect((await f.store.listStateChanges(f.waiting)).at(-1)).toMatchObject({
      reason: "coordination_approved",
      actor: { kind: "user", id: "github:1" },
    });
    expect(await f.claimRun()).toMatchObject({ work_item_id: f.waiting, kind: "implement" });
  });

  it("/approve on an implementing item whose run is not held is refused, naming the state", async () => {
    const source = new DepSource();
    const f = await setup(source);
    await f.item(3);
    await f.controller.handleEvent({ kind: "spec_approved", source: issue(3).source, comment_id: "701", approver: alice, note: "" });
    const reply = source.comments.find((c) => c.marker === "<!-- factory:refused:701 -->")!;
    expect(reply.body).toContain("no implement run is held by coordination cost (the item is implementing)");
  });
});

describe("the file lists the cost reads", () => {
  it("triage stores files_to_change; the implement run stores the PR's file list", async () => {
    const f = await pipeline();
    f.sandbox.changedFiles = [".github/workflows/scope.yml"];
    const a = await f.submit();
    await f.step();
    expect(await f.item(a)).toMatchObject({
      files_to_change: triageSpec.files_to_change,
      pr_files: [".github/workflows/scope.yml"],
      stage: "REVIEW",
    });
  });
});
