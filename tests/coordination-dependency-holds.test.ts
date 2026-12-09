import { describe, expect, it } from "vitest";
import { DEPENDENCY_STATE_TTL_MS } from "../src/controller/units/coordination/coordination.unit.js";
import { statusOf } from "../src/shared/status-label.js";
import type { ForgeEvent } from "../src/shared/forge.js";
import { alice } from "./helpers/fakes/config.js";
import { issue } from "./helpers/store.js";
import { DepSource, setup } from "./helpers/coordination-setup.js";

describe("dependency holds (design §5, 2026-11-03)", () => {
  it("a dependency on an open item: blocked_on dependency, the reason names #N, the run is not claimed, the label stays implementing", async () => {
    const source = new DepSource();
    const f = await setup(source);
    source.links.set("o/r#1", [{ depends_on: "o/r#92", kind: "depends_on" }]);
    const a = await f.item(1);
    await f.controller.tickCoordination();
    expect(await f.get(a)).toMatchObject({ stage: "RUNNING", blocked_on: "dependency", blocked_reason: "waiting for #92 to merge" });
    expect(statusOf(await f.get(a))).toBe("implementing");
    expect(source.statusLabels(issue(1).source)).toEqual(["implementing"]);
    expect(await f.planned()).toEqual([]);
    expect(await f.queued(a)).toHaveLength(1);
    expect(source.comments.find((c) => c.marker === `<!-- factory:dependency-hold:${a}:o/r#92 -->`)!.body)
      .toContain("waiting for #92 to merge");
    // A second tick changes nothing and posts nothing new.
    const version = (await f.get(a)).version;
    await f.controller.tickCoordination();
    expect((await f.get(a)).version).toBe(version);
    expect(source.comments).toHaveLength(1);
  });

  it("when the dependency's PR merges, the held run is claimable on the next claim with no other action", async () => {
    const source = new DepSource();
    const f = await setup(source);
    const dep = await f.item(92, { stage: "REVIEW", change_ref: "192" }, []);
    source.links.set("o/r#1", [{ depends_on: "o/r#92", kind: "sub_issue" }]);
    const a = await f.item(1);
    await f.controller.tickCoordination();
    expect(await f.planned()).toEqual([]);
    // The merge lands on the base branch: the dependency closes with its merge sha, and its dependents move.
    const merged: ForgeEvent = { kind: "change_merged", change_ref: "192", head_branch: `factory/${dep}`, merge_sha: "m192", merger: alice };
    await f.controller.handleEvent(merged);
    expect(await f.get(dep)).toMatchObject({ stage: "CLOSED", close_reason: "completed", merge_sha: "m192" });
    expect(await f.get(a)).toMatchObject({ blocked_on: "none", blocked_reason: null });
    expect(await f.claim()).toMatchObject({ work_item_id: a, kind: "implement" });
    expect((await f.store.listStateChanges(a)).map((c) => c.reason).slice(-2)).toEqual(["dependency_hold", "dependency_released"]);
  });

  it("an item outside the factory: its state is read from the source on the next pass and written to the store", async () => {
    const source = new DepSource();
    const f = await setup(source);
    source.links.set("o/r#1", [{ depends_on: "other/repo#5", kind: "blocked_by" }]);
    const a = await f.item(1);
    await f.controller.tickCoordination();
    expect((await f.get(a)).blocked_reason).toBe("waiting for other/repo#5 to merge");
    source.states.set("other/repo#5", "merged");
    // The forge's answer is reused for 10 minutes (issue #254): before that the item still waits.
    f.clock.advance(DEPENDENCY_STATE_TTL_MS - 1);
    await f.controller.tickCoordination();
    expect((await f.get(a)).blocked_on).toBe("dependency");
    f.clock.advance(1);
    await f.controller.tickCoordination();
    expect(await f.store.listDependencyEdges({ work_item_id: a })).toMatchObject([{ depends_on: "other/repo#5", state: "merged" }]);
    expect((await f.get(a)).blocked_on).toBe("none");
    expect(await f.claim()).toMatchObject({ work_item_id: a });
  });

  it("a dependency closed without a merge: blocked on a human, the reason names it, no run stays queued", async () => {
    const source = new DepSource();
    const f = await setup(source);
    const dep = await f.item(92, { stage: "REVIEW", change_ref: "192" }, []);
    source.links.set("o/r#1", [{ depends_on: "o/r#92", kind: "depends_on" }]);
    const a = await f.item(1);
    await f.controller.tickCoordination();
    await f.controller.handleEvent({ kind: "change_closed", change_ref: "192", head_branch: `factory/${dep}` });
    expect(await f.get(a)).toMatchObject({ stage: "RUNNING", blocked_on: "human", blocked_reason: "dependency_closed:#92" });
    expect(await f.queued(a)).toEqual([]);
    expect(await f.planned()).toEqual([]);
    const comment = source.comments.find((c) => c.marker === `<!-- factory:dependency-closed:${a}:o/r#92 -->`)!;
    expect(comment.body).toContain("#92, which this item depends on, was closed without a merge");

    // The same for an issue outside the factory closed as not planned.
    source.links.set("o/r#2", [{ depends_on: "o/r#94", kind: "depends_on" }]);
    source.states.set("o/r#94", "closed_unmerged");
    const b = await f.item(2);
    await f.controller.tickCoordination();
    expect(await f.get(b)).toMatchObject({ blocked_on: "human", blocked_reason: "dependency_closed:#94" });
    expect(await f.queued(b)).toEqual([]);
  });

  it("a dependency cycle is refused: blocked on a human, one comment naming the cycle (once, by marker), no run queued", async () => {
    const source = new DepSource();
    const f = await setup(source);
    source.links.set("o/r#10", [{ depends_on: "o/r#11", kind: "depends_on" }]);
    source.links.set("o/r#11", [{ depends_on: "o/r#10", kind: "blocked_by" }]);
    const a = await f.item(10);
    const b = await f.item(11);
    await f.controller.tickCoordination();
    await f.controller.tickCoordination();
    expect(await f.get(a)).toMatchObject({ blocked_on: "human", blocked_reason: "dependency_cycle: #10 → #11 → #10" });
    expect(await f.get(b)).toMatchObject({ blocked_on: "human", blocked_reason: "dependency_cycle: #11 → #10 → #11" });
    for (const id of [a, b]) {
      expect(await f.queued(id)).toEqual([]);
      const comments = source.comments.filter((c) => c.marker === `<!-- factory:dependency-cycle:${id} -->`);
      expect(comments).toHaveLength(1);
    }
    expect(source.comments.find((c) => c.marker === `<!-- factory:dependency-cycle:${a} -->`)!.body).toContain("#10 → #11 → #10");
    expect(await f.planned()).toEqual([]);
  });

  it("/retry on a dependency closed unmerged reads the dependencies again: a PR closed unmerged still refuses, a fixed link releases", async () => {
    const source = new DepSource();
    const f = await setup(source);
    const dep = await f.item(92, { stage: "REVIEW", change_ref: "192" }, []);
    source.links.set("o/r#1", [{ depends_on: "o/r#92", kind: "depends_on" }]);
    const a = await f.item(1);
    await f.controller.tickCoordination();
    await f.controller.handleEvent({ kind: "change_closed", change_ref: "192", head_branch: `factory/${dep}` });
    expect(await f.get(a)).toMatchObject({ blocked_on: "human", blocked_reason: "dependency_closed:#92" });
    // The block's comment names the command that re-checks it.
    expect(source.comments.find((c) => c.marker === `<!-- factory:dependency-closed:${a}:o/r#92 -->`)!.body).toContain("`/retry`");

    // The PR stays closed unmerged: refused, nothing changes, no run queued.
    const before = await f.get(a);
    await f.controller.handleEvent({ kind: "retry_requested", source: issue(1).source, comment_id: "601", requester: alice });
    expect(await f.get(a)).toEqual(before);
    expect(source.comments.find((c) => c.marker === "<!-- factory:refused:601 -->")!.body).toContain("#92 is still closed without a merge");
    expect(await f.queued(a)).toEqual([]);

    // The link now points at an open issue outside the factory: read at once (no refresh interval), a new
    // implement run queued with the human as actor, then held as any dependency hold.
    source.links.set("o/r#1", [{ depends_on: "other/repo#5", kind: "depends_on" }]);
    await f.controller.handleEvent({ kind: "retry_requested", source: issue(1).source, comment_id: "602", requester: alice });
    expect(await f.get(a)).toMatchObject({ blocked_on: "dependency", blocked_reason: "waiting for other/repo#5 to merge" });
    expect(await f.queued(a)).toHaveLength(1);
    expect(await f.planned()).toEqual([]);
    const retried = (await f.store.listStateChanges(a)).find((c) => c.reason === "retry_requested")!;
    expect(retried).toMatchObject({ actor: { kind: "user" }, detail: { released: "dependency_closed:#92" } });

    // It merges: released on the next read, and the run is claimed.
    source.states.set("other/repo#5", "merged");
    f.clock.advance(10 * 60_000);
    await f.controller.tickCoordination();
    expect(await f.claim()).toMatchObject({ work_item_id: a, kind: "implement" });
  });

  it("/approve on a dependency hold does not lift it, and the reply says why", async () => {
    const source = new DepSource();
    const f = await setup(source);
    source.links.set("o/r#1", [{ depends_on: "o/r#92", kind: "depends_on" }]);
    const a = await f.item(1);
    await f.controller.tickCoordination();
    const before = await f.get(a);
    await f.controller.handleEvent({ kind: "spec_approved", source: issue(1).source, comment_id: "501", approver: alice, note: "" });
    expect(await f.get(a)).toEqual(before);
    const reply = source.comments.find((c) => c.marker === "<!-- factory:refused:501 -->")!;
    expect(reply.body).toContain("waiting for a dependency to merge (waiting for #92 to merge)");
    expect(reply.body).toContain("does not lift a dependency hold");
    expect(await f.planned()).toEqual([]);
  });
});
