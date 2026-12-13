// A builder's departures from the spec at the review (design 04-review): the finished session's comment that lists
// them, and the block that asks the owner when a review finds one nobody answered. The reviewer never reads them: only
// the owner's `/approve` (commands/departures.ts) or `/note` gives it the reason.

import type { Ctx } from "../context.js";
import type { Decision, Run, Tier, WorkItem } from "../support.js";
import { departureLines, sessionDepartures, unansweredDepartures } from "../../../shared/commands.js";
import { BUILT_DIFFERENTLY_FINDING, type ReviewOutput, findingLine } from "../../../shared/outputs.js";
import { DEPARTURE_UNANSWERED } from "../../../shared/phase.js";
import { SYSTEM, footerAfter, quote } from "./run-results.unit.js";

/** The list as the factory posts it, each text quoted: a line of it never reads as a command. */
const listed = (texts: readonly string[]): string[] => {
  const [head, ...rest] = departureLines(texts);
  return [head!, ...rest.flatMap((l) => ["", quote(l.replace(/<!--/g, "<! --"))])];
};

/** One comment with the departures a finished session left, keyed on its run; none: nothing. */
export async function departuresComment(c: Ctx, it: WorkItem, run: Run): Promise<void> {
  const texts = sessionDepartures(run).map((d) => d.text);
  if (texts.length === 0) return;
  await c.unit("outbox").comment(it, `departures:${run.id}`, [
    ...listed(texts), "",
    "The builder wrote these; the reviewer does not read them. If the review finds one, the item stops and asks you.",
  ].join("\n"));
}

/**
 * A `bug` review whose built-differently finding names a line an unanswered departure quotes: blocked on the owner, one
 * comment keyed on the run with every unanswered departure and the other findings, no implement run. Null: no such finding.
 */
export async function departureBlock(c: Ctx, it: WorkItem, run: Run, review: ReviewOutput, fields: { tier?: Tier; token_cost?: number }): Promise<Decision> {
  const open = unansweredDepartures(await c.k.reader.listRuns(it.id), await c.k.reader.listStateChanges(it.id));
  const matches = (f: ReviewOutput["findings"][number]) => {
    const line = f.kind === "code" && f.text.startsWith(BUILT_DIFFERENTLY_FINDING) ? f.text.slice(BUILT_DIFFERENTLY_FINDING.length).trim() : "";
    return line !== "" && open.some((d) => d.text.includes(line));
  };
  const others = review.findings.filter((f) => !matches(f));
  if (others.length === review.findings.length) return null;
  const patch = { ...fields, blocked_on: "human" as const, blocked_reason: DEPARTURE_UNANSWERED };
  await c.unit("outbox").comment(it, `departure-unanswered:${run.id}`, [
    ...listed(open.map((d) => d.text)), "",
    "The review found the change built differently from the spec there. `/approve` accepts every departure above and runs the review again; `/revise <feedback>` refuses them and sends your words to the implementer.",
    ...(others.length > 0 ? ["", "The review also found:", "", ...others.map((f) => quote(findingLine(f)))] : []),
    "", footerAfter(it, patch),
  ].join("\n"));
  return { patch, actor: SYSTEM, reason: DEPARTURE_UNANSWERED, detail: { run_id: run.id, departures: open.length }, ack_run: run.id };
}
