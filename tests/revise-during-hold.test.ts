import { describe, expect, it } from "vitest";
import { REVISE_APPLIED, REVISE_HOLD_PATH, REVISE_QUEUED, pendingRevises } from "../src/controller/units/commands/queued-revise.js";
import { runKey } from "../src/shared/policy.js";
import { alice, config } from "./helpers/fakes/config.js";
import { issue } from "./helpers/store.js";
import { DepSource, setup } from "./helpers/coordination-setup.js";

// A `/revise` sent during a dependency hold is stored as queued feedback and applied when the hold clears
// (design 04-gate-commands, 05-dependencies).

async function held(patch: Parameters<Awaited<ReturnType<typeof setup>>["item"]>[1] = {}) {
  const source = new DepSource();
  const f = await setup(source);
  source.links.set("o/r#1", [{ depends_on: "o/r#92", kind: "depends_on" }]);
  const id = await f.item(1, patch);
  await f.controller.tickCoordination();
  expect(await f.get(id)).toMatchObject({ blocked_on: "dependency" });
  let n = 0;
  const revise = async (feedback: string, comment_id = `c${++n}`) => {
    source.queue.push({ kind: "revise_requested", source: issue(1).source, comment_id, requester: alice, feedback });
    await f.controller.tickIntake();
    return comment_id;
  };
  const release = async () => {
    source.states.set("o/r#92", "merged");
    f.clock.advance(11 * 60_000);
    await f.controller.tickCoordination();
  };
  const refusals = () => source.comments.filter((x) => x.marker.startsWith("<!-- factory:refused:"));
  const rows = async (reason: string) => (await f.store.listStateChanges(id)).filter((x) => x.reason === reason);
  return { ...f, source, id, revise, release, refusals, rows };
}

describe("/revise during a dependency hold", () => {
  it("is stored as one revise_queued row with no field change, and the reply names the path", async () => {
    const f = await held();
    const cid = await f.revise("keep X");
    expect(f.refusals()).toEqual([]);
    const rows = await f.rows(REVISE_QUEUED);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.changes).toEqual({});
    expect(rows[0]!.detail).toMatchObject({ comment_id: cid, feedback: "keep X" });
    const reply = f.source.comments.filter((x) => x.marker === `<!-- factory:revise-queued:${cid} -->`);
    expect(reply).toHaveLength(1);
    expect(reply[0]!.body).toContain(REVISE_HOLD_PATH);
    expect(REVISE_HOLD_PATH).toBe("queued: applies when the dependency merges");
  });

  it("refuses empty feedback and stores nothing; the same comment ID stores nothing more", async () => {
    const f = await held();
    await f.revise("   ");
    expect(f.refusals()).toHaveLength(1);
    expect(await f.rows(REVISE_QUEUED)).toEqual([]);
    const cid = await f.revise("keep X");
    await f.revise("keep X", cid);
    expect(await f.rows(REVISE_QUEUED)).toHaveLength(1);
  });

  it("with no pending feedback the release is dependency_released and the implement run starts", async () => {
    const f = await held();
    await f.release();
    expect(await f.rows("dependency_released")).toHaveLength(1);
    expect(await f.rows(REVISE_APPLIED)).toEqual([]);
    expect(await f.claim()).toMatchObject({ work_item_id: f.id, kind: "implement" });
  });

  it("with pending feedback below the limit the release is one revise_applied transition back to triage", async () => {
    const f = await held();
    const a = await f.revise("keep X"), b = await f.revise("and Y");
    await f.release();
    const it = await f.get(f.id);
    expect(it).toMatchObject({ stage: "NEW", blocked_on: "none", revision_count: 1, spec_feedback: "keep X\n\nand Y" });
    const rows = await f.rows(REVISE_APPLIED);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail?.comment_ids).toBe(JSON.stringify([a, b]));
    expect(await f.rows("dependency_released")).toEqual([]);
    const runs = await f.store.listRuns(f.id);
    expect(runs.filter((r) => r.kind === "implement").every((r) => r.status !== "queued")).toBe(true);
    const triage = runs.filter((r) => r.kind === "triage" && r.status === "queued");
    expect(triage).toHaveLength(1);
    expect(triage[0]!.idempotency_key).toBe(`${runKey(it, "triage")}:v1`);
    expect(pendingRevises(await f.store.listStateChanges(f.id))).toEqual([]);
  });

  it("at the revision limit the item waits at the spec gate and the feedback is settled", async () => {
    const f = await held({ revision_count: config.max_loops });
    const a = await f.revise("keep X");
    await f.release();
    expect(await f.get(f.id)).toMatchObject({ stage: "READY", blocked_on: "human", blocked_reason: "max_revisions", revision_count: config.max_loops });
    const runs = await f.store.listRuns(f.id);
    expect(runs.filter((r) => r.status === "queued")).toEqual([]);
    expect(runs.some((r) => r.kind === "triage")).toBe(false);
    const comment = f.source.comments.filter((x) => x.marker === `<!-- factory:max-revisions-hold:${f.id} -->`);
    expect(comment).toHaveLength(1);
    expect(comment[0]!.body).toContain("/approve");
    const row = (await f.rows("max_revisions"))[0]!;
    expect(row.detail?.comment_ids).toBe(JSON.stringify([a]));
    expect(pendingRevises(await f.store.listStateChanges(f.id))).toEqual([]);
  });
});
