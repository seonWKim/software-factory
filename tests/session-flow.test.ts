import { describe, expect, it } from "vitest";
import { claimNext } from "./helpers/bus-claim.js";
import { type H, STRICT, W1, harness } from "./helpers/harness.js";

/** Item #1 with a queued implement run held at cost 1 by item #2's running implement run (src/a/x.ts under src/a/); `approve` lifts it as `/approve` does. */
async function held(h: H, approve: boolean) {
  const other = await h.running(2, ["src/a/x.ts"]);
  await h.enqueue(other, "implement", "i2");
  const otherRun = (await claimNext(h.store, h.clock, W1, ["implement"], { coordination: STRICT }))!;
  const it0 = await h.running(1, ["src/a/"]);
  await h.enqueue(it0, "implement", "i1");
  expect(await claimNext(h.store, h.clock, W1, ["implement"], { coordination: STRICT })).toBeNull(); // the claim holds it and stores the decision
  const [decision] = await h.store.listClaimDecisions(it0.id);
  expect(decision).toMatchObject({ decision: "held", approved_by: null });
  if (approve) {
    const cur = await h.item(it0.id);
    const run = (await h.runs(it0.id, "implement"))[0]!;
    expect(await h.store.approveClaimHold({ id: it0.id, expected_version: cur.version, actor: { kind: "user", id: "u_owner" } as never, run_id: run.id })).toMatchObject({ ok: true });
  }
  return { it0, otherRun };
}

describe("an interactive start over a held implement run", () => {
  it("passes when the hold was approved: the queued run is replaced and the claim decision records the approval", async () => {
    const h = await harness();
    const { it0, otherRun } = await held(h, true);
    const queued = (await h.runs(it0.id, "implement"))[0]!;
    // Another item's running implement run overlaps, and still does not refuse.
    const r = await h.start(it0.id);
    expect(r.ok).toBe(true);
    expect((await h.runs(it0.id, "implement")).map((x) => x.status)).toEqual(["cancelled"]);
    const session = (await h.runs(it0.id, "interactive"))[0]!;
    const decisions = await h.store.listClaimDecisions(it0.id);
    const mine = decisions.find((d) => d.run_id === session.id);
    expect(mine).toMatchObject({ decision: "approved", approved_by: session.actor_id });
    expect(decisions.some((d) => d.run_id === queued.id)).toBe(true);
  });

  it("is refused as before when the hold was not approved", async () => {
    const h = await harness();
    const { it0 } = await held(h, false);
    const r = await h.start(it0.id);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/overlaps at cost 1 \(max_coordination_cost 1\)/);
    expect((await h.runs(it0.id, "implement")).map((x) => x.status)).toEqual(["queued"]);
  });

  it("is still refused when another item's running interactive run overlaps", async () => {
    const h = await harness();
    const { it0, otherRun } = await held(h, true);
    await h.store.completeRun(otherRun.id, otherRun.lease!.token, { status: "failed", error_code: "x", detail: "", infra: false });
    expect((await h.start((await h.running(3, ["src/a/y.ts"])).id)).ok).toBe(true); // an open session of #3 on src/a/
    const r = await h.start(it0.id);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/overlaps at cost 1 \(max_coordination_cost 1\)/);
  });
});
