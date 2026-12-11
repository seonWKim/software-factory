import { describe, expect, it } from "vitest";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import type { Tier } from "../src/shared/types.js";
import type { DecisionAnswer } from "../src/shared/command-notes.js";
import { alice, issueRef, triageSpec } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";

// Owner answers (design 04-agents.md): the answers stored on an approval bind every later spec of the item and its
// phases. The triage prompt carries them, and the controller holds a spec that drops one for `/approve`.

const ANSWERS: DecisionAnswer[] = [
  { question: "Which events does the calendar list?", answer: "Upcoming 7 days", accepted_default: false },
  { question: "Show the last sync?", answer: "yes", accepted_default: true },
];
const HEAD = "## Owner answers (binding)";

const DECISION = { question: ANSWERS[0]!.question, reason: "It sets the range.", options: ["Upcoming 7 days", "Today"], default: "Today", owner_only: false };
const CONFLICT = { summary: "", next_steps: "", spec_conflict: "criterion 1 needs web/calendar.tsx" };

/** A request value each spec keeps but the first, so the first spec waits for `/approve` at any tier (a tier is never lowered). */
const VALUE = "calendar-v2";

/**
 * A pipeline item whose first spec drops the request's value, so it waits for `/approve`, with one decision,
 * approved with `1: Upcoming 7 days`; the implementer then returns a spec conflict, and the revision's triage
 * answers `revised` (tier 1, keeping the value). `gate`: the spec gate's lowest tier; `standing`: turn on spec-t1.
 */
async function rewritten(revised: Record<string, unknown>, o: { gate?: Tier; standing?: boolean } = {}) {
  let implemented = 0;
  const f = await pipeline({
    implement: () => ({ output: implemented++ === 0 ? CONFLICT : { summary: "s", next_steps: "n" } }),
    config: { dials: { spec_gate_min_tier: o.gate ?? 3, auto_merge_max_tier: 0 } },
  });
  f.sandbox.commits = [];
  const specs = [
    { ...triageSpec, tier: 1, decisions: [DECISION] },
    { ...triageSpec, tier: 1, decisions: [], desired_output: `Uses \`${VALUE}\`.`, ...revised },
  ];
  f.runner.script.triage = () => ({ output: specs.length > 1 ? specs.shift() : specs[0] });
  f.source.queue.push({ kind: "item_requested", source: issueRef(1), requester: alice, title: "Calendar", body: `Use \`${VALUE}\`.` });
  await f.controller.tickIntake();
  const it = (await f.store.getWorkItemBySource("github_issue", issueRef(1).id))!;
  await f.step();
  expect(await f.item(it)).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
  if (o.standing) {
    f.source.queue.push({ kind: "standing_requested", source: it.source, comment_id: "s1", requester: alice, args: "accept spec-t1" });
    await f.controller.tickIntake();
  }
  f.source.queue.push({ kind: "spec_approved", source: it.source, comment_id: "c1", approver: alice, note: "1: Upcoming 7 days" });
  await f.controller.tickIntake();
  await f.step();
  const triagePrompts = f.runner.specs.filter((s: AgentRunSpec) => s.role === "triage").map((s) => s.prompt);
  const specComment = f.source.comments.filter((c) => c.marker.startsWith("<!-- factory:spec")).at(-1)?.body ?? "";
  return { f, item: await f.item(it), triagePrompts, specComment };
}

describe("a re-written spec that drops an owner answer", () => {
  it("the conflict revision's prompt holds the answers, and a spec that drops one waits for /approve with the missing line", async () => {
    // Tier 1 is under the spec gate (3): without the hold it would start on its own.
    const { f, item, triagePrompts, specComment } = await rewritten({ problem: "Show today's events." });
    expect(triagePrompts).toHaveLength(2);
    expect(triagePrompts[0]).not.toContain(HEAD);
    expect(triagePrompts[1]).toContain(HEAD);
    expect(triagePrompts[1]).toContain("Upcoming 7 days");
    expect(item).toMatchObject({ stage: "READY", blocked_on: "human", blocked_reason: "spec_pending", revision_count: 1 });
    expect(f.agentCalls("implement")).toBe(1);
    expect(specComment).toContain("### Owner answers missing in the spec");
    expect(specComment).toContain("Owner answer missing: 1: Upcoming 7 days");
    expect(specComment).not.toContain("### Values from the request missing in the spec");
    expect(specComment).toContain("waits for `/approve`, with no automatic or standing approval: the spec drops an owner answer (decision 1)");

    f.source.queue.push({ kind: "spec_approved", source: item.source, comment_id: "c2", approver: alice, note: "" });
    await f.controller.tickIntake();
    await f.step();
    expect(f.agentCalls("implement")).toBe(2);
  });

  it("a spec that keeps the answer verbatim, in any letter case and spacing, starts as before", async () => {
    const { f, item, specComment } = await rewritten({ problem: "Show the UPCOMING  7\ndays of events." });
    expect(item.blocked_reason).not.toBe("spec_pending");
    expect(f.agentCalls("implement")).toBe(2);
    expect(specComment).not.toContain("Owner answer missing");
  });

  it("an answer only offered again as a decision's option does not count as kept", async () => {
    const { item, specComment } = await rewritten({ decisions: [DECISION] });
    expect(item.blocked_reason).toBe("spec_pending");
    expect(specComment).toContain("Owner answer missing: 1: Upcoming 7 days");
  });

  it("a standing rule does not approve it, and does approve the spec that keeps it", async () => {
    // The spec gate at every tier, so the tier 1 revision would be the standing rule's.
    const dropped = await rewritten({ problem: "Show today's events." }, { gate: 1, standing: true });
    expect(dropped.item).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
    expect(dropped.specComment).toContain("Owner answer missing: 1: Upcoming 7 days");
    const kept = await rewritten({ problem: "Show the Upcoming 7 days." }, { gate: 1, standing: true });
    expect(kept.item.blocked_reason).not.toBe("spec_pending");
    expect((await kept.f.store.listStateChanges(kept.item.id)).map((c) => c.reason)).toContain("standing_approved");
  });
});
