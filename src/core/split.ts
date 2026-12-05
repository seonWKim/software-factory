import type { TriagePhase } from "../shared/outputs.js";
import type { Run, SourceRef, StateChangeDetail, WorkItem, WorkItemId } from "../shared/types.js";
import { type SizeCapChanges, sizeCaps } from "../shared/size-caps.js";
import { dependsOnIds, withDependsOn } from "./task-build.js"; import { type SizeEstimate, type SplitLimits } from "../shared/split-rule.js"; import { type Sizes, atSizeCheckpoint, estimateCap, parseSizeDetail, proposedCap } from "../shared/split-rule.js";

// Split specs (design 2026-11-01): when triage estimates a change near the size caps, it proposes 2 to 4
// ordered phases. On /approve the factory files one sub-issue per phase; each later phase is held until the
// one before it closes as completed. Pure: the controller does the I/O.

/** blocked_reason (with `blocked_on: upstream`, stage NEW) of a phase waiting for the phase before it. */
export const PHASE_HOLD = "phase_hold";
/** blocked_reason (with `blocked_on: upstream`, stage READY) of a split parent whose phases are filed and open. */
export const PHASES_OPEN = "phases_open";
/** State change reason on the parent when /approve filed every phase; its detail lists them. */
export const SPLIT_APPROVED = "split_approved";
/**
 * blocked_reason (with `blocked_on: upstream`, stage READY) of a split parent whose /approve claimed the filing:
 * only the approval that moved the parent here files its phases, through outbound. State change reason
 * `split_filing`, detail `comment_id` (the command that claimed it, which keys its filings), `note` and `tag`.
 */
export const SPLIT_FILING = "split_filing";

/** blocked_reason of an item whose implement run's diff was over its caps (the `too_large` phase). */
export const TOO_LARGE = "run_failed:implement:diff_too_large";

/** An `/approve` over the item's caps: where, the size it approves, the caps in force, the project's caps and the proposed one-time cap. */
export interface OverCap {
  at: "spec" | "too_large";
  sizes: Sizes;
  caps: SplitLimits;
  project_cap: SplitLimits;
  one_time_cap: SplitLimits;
}

/**
 * Whether an `/approve` on `it` approves a change over its size caps (design 04-split-specs, 2026-11-24): at `too_large`,
 * the blocked diff's size from its run's failure detail (`{ sizes: null }` when the run recorded none); at the spec gate,
 * a spec at its size checkpoint (`spec`, the latest), its estimate. Null for any other approval. `settings` holds the
 * project's caps; the caps in force are the item's (`sizeCaps` over its state changes, `changes`).
 */
export function overCap(
  it: Pick<WorkItem, "stage" | "blocked_reason">, runs: readonly Run[], changes: SizeCapChanges,
  spec: (SizeEstimate & { phases?: readonly unknown[] }) | null, settings: SplitLimits,
): OverCap | { sizes: null } | null {
  const caps = sizeCaps(changes, settings), project_cap = sizeCaps([], settings);
  const over = (at: OverCap["at"], sizes: Sizes): OverCap =>
    ({ at, sizes, caps, project_cap, one_time_cap: at === "spec" ? estimateCap(sizes, caps) : proposedCap(sizes, caps) });
  if (it.blocked_reason === TOO_LARGE) {
    const run = runs.filter((r) => r.kind === "implement" && r.outcome?.status === "failed" && r.outcome.error_code === "diff_too_large").at(-1);
    const sizes = run?.outcome?.status === "failed" ? parseSizeDetail(run.outcome.detail) : null;
    return sizes ? over("too_large", sizes) : { sizes: null };
  }
  const atGate = it.stage === "READY" && (it.blocked_reason === "spec_pending" || it.blocked_reason === "max_revisions");
  return atGate && spec && atSizeCheckpoint(spec, caps) ? over("spec", { lines: spec.estimated_lines, files: spec.estimated_files }) : null;
}

/** The split comment's lines listing the goal lines in order, after the phase list; none without any. */
export function goalLinesText(goal: readonly string[] | undefined): string[] {
  return goal && goal.length > 0 ? ["", "The whole split is done when:", ...goal.map((g) => `- ${g}`)] : [];
}

/**
 * The marker a phase's sub-issue body carries: unique per (parent item, phase number), so filing again finds
 * the issue already filed instead of filing a second one.
 */
export function phaseMarker(parent: WorkItemId, index: number): string {
  return `<!-- factory:phase:${parent}:${index} -->`;
}

/** `#163` for `owner/repo#163`: the forge links it in the same repo. Any other id stays as it is. */
function issueRef(ref: SourceRef): string {
  const i = ref.id.lastIndexOf("#");
  return i >= 0 ? ref.id.slice(i) : ref.id;
}

/** The text of a phase's sub-issue (the source appends the marker). The phase becomes an ordinary work item. */
export function phaseIssueBody(p: {
  parent: SourceRef;
  phase: TriagePhase;
  index: number;
  total: number;
  depends_on: SourceRef | null;
}): string {
  const wait = p.depends_on
    ? `It waits for ${issueRef(p.depends_on)}: the factory holds it until that phase is closed as completed.`
    : "It is the first phase, so it starts at once.";
  return [
    "## In short",
    "",
    `Phase ${p.index} of ${p.total}. ${firstSentence(p.phase.problem)}`,
    "",
    `Part of ${issueRef(p.parent)}, filed by the factory when the split spec was approved. ${wait}`,
    "",
    "### Problem",
    p.phase.problem,
    "",
    "### Done when",
    ...p.phase.done_criteria.map((c) => `- ${c}`),
    "",
    "### Allowed paths",
    ...p.phase.allowed_paths.map((a) => `- \`${a}\``),
  ].join("\n");
}

/** The first sentence of `text` (up to its first ". " or line break), or the whole first line. */
function firstSentence(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  const end = line.search(/\.\s/);
  return end >= 0 ? line.slice(0, end + 1) : line;
}

/** The issue title of a phase. A "Phase N:" (or "Phase N/M:") the model already wrote is dropped, so it never repeats. */
export function phaseTitle(index: number, total: number, title: string): string {
  return `Phase ${index}/${total}: ${title.replace(/^\s*phase\s+\d+(?:\s*\/\s*\d+)?\s*[:.\-–]\s*/i, "")}`;
}

/**
 * What a phase's intake row records (state change detail), for the audit trail: its parent, its place, the phase
 * it waits for. The controller reads the link from the work item's own `parent_id` and `phase` columns.
 */
export interface PhaseLink {
  parent_work_item_id: string;
  phase: number;
  phases: number;
  /** The source id of the phase before it; null for the first phase. */
  depends_on: string | null;
}

export function phaseLinkDetail(l: PhaseLink): StateChangeDetail {
  return { parent_work_item_id: l.parent_work_item_id, phase: l.phase, phases: l.phases, depends_on: l.depends_on };
}

/** The source ids of a split parent's phases, in order, from its `split_approved` detail. */
export function parseSubIssues(d: StateChangeDetail | null | undefined): string[] | null {
  if (!d || typeof d.sub_issues !== "string") return null;
  try {
    const v: unknown = JSON.parse(d.sub_issues);
    return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") ? v : null;
  } catch {
    return null;
  }
}

/**
 * A local phase's problem text: `text` with each `Depends on:` wi_/tk_ id of its split parent's problem and filed text
 * (`task create --depends-on`), so its implement run waits for what the parent waited for (design 05-dependencies, 2026-11-26).
 */
export function withParentDependsOn(text: string, parent: Pick<WorkItem, "problem" | "issue_text">): string {
  return withDependsOn(text, [...dependsOnIds(parent.problem), ...dependsOnIds(parent.issue_text ?? "")]);
}
