import { type CommandState } from "./command-specs.js"; import { commandFooter } from "./commands.js";
import { doneCheckText } from "./done-checks.js";
import { CLOSES_ITEM_REASON, MAX_DECISIONS, type OptionChange, type SpecDecision, type TriageOutput, type TriagePhase, optionChange } from "./outputs.js";
import { type MissingAnswer, missingAnswers, missingValues, specText } from "./given-values.js";
import { inShortParagraphs } from "./pr-body.js";
import type { Tier } from "./types.js";

/** The first answer that picks an option marked closes_item: its decision's number (1-based) and the answer; null when none does. */
export function closingAnswer(decisions: readonly Pick<SpecDecision, "option_changes">[], answers: readonly { answer: string | null }[]): { n: number; answer: string } | null {
  for (const [i, d] of decisions.entries()) {
    const answer = answers[i]?.answer ?? null;
    if (answer !== null && optionChange(d, answer)?.closes_item) return { n: i + 1, answer };
  }
  return null;
}

/** The note of an approval that closes the item: the decision and the answer that close it. */
export const closingNote = (c: { n: number; answer: string }): string =>
  `Closed at approval: decision ${c.n} answered "${c.answer}", an option that closes the item with no change, so no implement run was queued.`;

/** What else fed the effective tier, so a raise above the agent's tier can be explained, and what triage's paths gained. */
interface TierSources {
  /** Highest floor matched by the allowed paths, if any. */
  floor?: Tier | null;
  /** Tier the work item already had; a tier is never lowered. */
  previous?: Tier | null;
  /** Paths the companion step added to `allowed_paths` (design 04-triage.md), each with the path that caused it. */
  added?: readonly AddedPath[];
  /** Paths granted before this spec that it does not cover, kept in `allowed_paths` (design 04-triage.md). */
  kept?: readonly string[];
}

const FOOTER =
  "Reply `/approve` to start implementation, `/reject <reason>` to close, or `/revise <feedback>` to get a new spec.";

function raiseReason(tier: Tier, from: TriageOutput["tier"], why: TierSources): string {
  if (why.floor != null && why.floor === tier) return "a path is under a floor";
  if (why.previous != null && why.previous === tier) {
    return `the work item already had tier ${tier}, and a tier is never lowered`;
  }
  return `factory policy does not allow tier ${from} here`;
}

const code = (p: string): string => `- \`${p}\``;

/** The phases of a split spec, in order (design 2026-11-01). Only a spec with phases has this section. */
function splitSection(spec: TriageOutput, phases: TriagePhase[]): string[] {
  const out = [
    "### Split into phases",
    `Triage estimates this change at about ${spec.estimated_lines} lines in ${spec.estimated_files} files, too close to the size limits to review in one change.`,
    `\`/approve\` files one sub-issue per phase, in this order, each linked to this issue. Each phase after the first waits until the one before it is closed as completed. Each phase gets its own spec and its own \`/approve\`. This issue closes as completed when the last phase does.`,
  ];
  phases.forEach((p, i) => {
    out.push(
      "",
      `#### Phase ${i + 1} of ${phases.length}: ${p.title}`,
      p.problem,
      "",
      "Done when:",
      ...p.done_criteria.map((c) => `- ${c}`),
      "",
      "Allowed to change:",
      ...p.allowed_paths.map(code),
    );
  });
  return out;
}

/** `2026-11-11 10:00 UTC` from an ISO time (issue #586); the text as is when it is not one. */
export const utcMinute = (iso: string): string => (/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso);

/**
 * The footer of a spec auto mode approved (issue #586): a line naming the approval, its tier and its time, then the
 * commands for `s`, the state after the approval. `/approve` is never listed, so no source offers it on this spec.
 */
export function autoApprovedFooter(s: CommandState, tier: Tier, at: string): string {
  return [`Approved automatically (auto mode, tier ${tier}) at ${utcMinute(at)}.`, "", commandFooter(s, ["approve"])].join("\n");
}

/** Done criteria shown before the rest fold into a `<details>` block (issue #229). */
const VISIBLE_DONE = 10;

/** List lines past the first `n` go in a collapsed block, so a long list stays short to scan. */
function folded(lines: readonly string[], n: number, summary: (rest: number) => string): string[] {
  const out = lines.slice(0, n);
  const rest = lines.slice(n);
  if (rest.length > 0) out.push("", `<details><summary>${summary(rest.length)}</summary>`, "", ...rest, "", "</details>");
  return out;
}

/** `folded` for a bullet list. */
function bulletsFolded(items: readonly string[], n: number, summary: (rest: number) => string): string[] {
  return folded(items.map((c) => `- ${c}`), n, summary);
}

const words = (t: string): string[] => t.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? [];

/** True when `desired_output` says little the done criteria do not: most of its words are already there. */
export function repeatsDone(desired: string, done: readonly string[]): boolean {
  const own = words(desired);
  if (own.length === 0) return true;
  const known = new Set(words(done.join(" ")));
  return own.filter((w) => known.has(w)).length / own.length >= 0.7;
}

/**
 * What each option of a decision changes (design 04-triage, 2026-11-21), one nested bullet per option that changes
 * anything, under the decision's line: the paths it needs outside the allowed paths, the done-when lines it changes,
 * and that the approval closes the item when the option is marked closes_item (2026-11-30).
 */
function optionLines(changes: readonly OptionChange[]): string[] {
  return changes.map((c) => {
    const parts = [
      ...(c.extra_paths.length ? [`needs ${c.extra_paths.map((p) => `\`${p}\``).join(", ")} (add with \`+paths\`)`] : []),
      ...(c.done_when.length ? [`changes done when: ${c.done_when.join("; ")}`] : []),
      ...(c.closes_item ? [`the approval closes the item at approval, with no implement run (\`${CLOSES_ITEM_REASON}\`)`] : []),
    ];
    return `   - If you answer "${c.option}": ${parts.join("; ")}`;
  });
}

/**
 * How to answer the numbered decisions (issue #527): the reply the command parser reads on an `/approve` from any
 * source, one `N: <answer>` line per decision (src/shared/command-notes.ts), and what an unanswered one takes.
 */
function answerBlock(n: number): string[] {
  return [
    "To answer, reply `/approve` with one `N: <answer>` line per decision. A decision you do not answer takes its default.",
    "",
    "```",
    "/approve",
    ...Array.from({ length: n }, (_, i) => `${i + 1}: <answer>`),
    "```",
  ];
}

/**
 * The request's given values the spec dropped (design 04-agents.md, Given values): what holds a spec for a person's
 * `/approve`. None for an item whose request text was not kept (`issue_text` null).
 */
export const droppedValues = (spec: TriageOutput, request: string | null): string[] => (request === null ? [] : missingValues(request, specText(spec)));

/**
 * The owner's stored answers (design 04-agents.md, Owner answers) a re-written spec dropped: what holds it for a
 * person's `/approve` like a dropped request value. Matched outside the spec's decisions (`specText`).
 */
export const droppedAnswers = (spec: TriageOutput, answers: readonly { answer: string | null }[]): MissingAnswer[] =>
  missingAnswers(answers.map((a) => a.answer), specText(spec, { decisions: false }));

/** The hold line above the footer of a spec that dropped given values or owner answers: it names each one. */
export function heldNote(missing: readonly string[], answers: readonly MissingAnswer[] = []): string {
  const why = [
    ...(missing.length ? [`${missing.length === 1 ? "a value" : "values"} the request states (${missing.map((v) => `\`${v}\``).join(", ")})`] : []),
    ...(answers.length ? [`${answers.length === 1 ? "an owner answer" : "owner answers"} (${answers.map((a) => `decision ${a.n}`).join(", ")})`] : []),
  ];
  return `This spec waits for \`/approve\`, with no automatic or standing approval: the spec drops ${why.join(" and ")}.\n\n`;
}

/** The spec comment's section naming the request's given values the spec dropped (design 04-agents.md, Given values). */
function missingSection(missing: readonly string[]): string[] {
  return [
    "### Values from the request missing in the spec",
    "The request states these exact values, and the spec text does not hold them. Check each one before you `/approve`, or `/revise` to get a spec that keeps them:",
    ...missing.map(code),
  ];
}

/** The spec comment's section naming the owner's stored answers the spec dropped, one `Owner answer missing:` line each. */
function answersSection(answers: readonly MissingAnswer[]): string[] {
  return [
    "### Owner answers missing in the spec",
    "You answered these decisions on an earlier approval, and the spec text does not hold the answer. Check each one before you `/approve`, or `/revise` to get a spec that keeps them:",
    ...answers.map((a) => `- Owner answer missing: ${a.n}: ${a.answer}`),
  ];
}

/**
 * The triage spec comment a human reads before typing /approve, /reject or /revise (layout issue #229): In
 * short, Problem, Decisions for you, Applied defaults, Done when, scope, Files, Risk. `footer` replaces the default last line;
 * the controller passes the command footer for the spec gate (`commandFooter`). `approved`: the spec was approved with
 * no reply (auto mode, a standing rule, the parent's split), so it has no answer block asking for `/approve` (issue #586).
 * `missing`: the request's given values the spec dropped (`missingValues`), listed in their own section before the footer;
 * `answers`: the owner's stored answers it dropped (`droppedAnswers`), in the next section.
 */
export function renderSpec(
  spec: TriageOutput, tier: Tier, why: TierSources = {}, footer: string = FOOTER, o: { approved?: boolean; missing?: readonly string[]; answers?: readonly MissingAnswer[] } = {},
): string {
  // The plain AS-IS → TO-BE statement comes first, so the reader has the idea before any file-level detail.
  const out = ["## Factory spec", "", "### In short (AS-IS → TO-BE)", inShortParagraphs(spec.in_short), ""];
  out.push("### Problem", spec.problem, "");
  // The decisions are numbered (issue #526): `/approve` answers decision N with an `N: <answer>` line.
  const decisions = [
    ...(tier > spec.tier ? [`- Tier raised from ${spec.tier} to ${tier} because ${raiseReason(tier, spec.tier, why)}.`] : []),
    ...(spec.decisions ?? []).map((d, i) => [`${i + 1}. ${d}`, ...optionLines(spec.decision_items?.[i]?.option_changes ?? [])].join("\n")),
  ];
  if (decisions.length > 0) {
    out.push("### Decisions for you", ...folded(decisions, MAX_DECISIONS, (n) => `${n} more`), "");
    if (spec.decisions?.length && !o.approved) out.push(...answerBlock(spec.decisions.length), "");
  }
  // Owner defaults triage applied instead of asking (issue #315): shown apart, so they are not mistaken for questions.
  if (spec.applied_defaults?.length) out.push("### Applied defaults", ...spec.applied_defaults.map((d) => `- ${d}`), "");
  // Each line with its check or manual reason (design 04-triage, 2026-11-22); an older spec has none.
  const done = spec.done_criteria.map((c, i) => (spec.done_checks?.[i] ? `${c} (${doneCheckText(spec.done_checks[i])})` : c));
  out.push("### Done when", ...bulletsFolded(done, VISIBLE_DONE, (n) => `${n} more done criteria`), "");
  if (!repeatsDone(spec.desired_output, spec.done_criteria)) {
    out.push("<details><summary>What the PR contains</summary>", "", spec.desired_output, "", "</details>", "");
  }
  if (spec.in_scope && spec.out_of_scope) {
    if (spec.in_scope.length > 0) out.push("### In scope", ...spec.in_scope.map((c) => `- ${c}`), "");
    out.push("### Out of scope", ...(spec.out_of_scope.length > 0 ? spec.out_of_scope.map((c) => `- ${c}`) : ["- (nothing named)"]), "");
  } else {
    // An older triage output: one scope text with both sides.
    out.push("### Scope", spec.scope, "");
  }
  out.push("### Files", "Allowed to change:", ...spec.allowed_paths.map(code));
  // One line per path the companion step added (design 04-triage.md), naming the path that caused it.
  if (why.added?.length) {
    out.push("", "Added by `path_companions`:", ...why.added.map((a) => `- \`${a.path}\`: added because the spec names \`${a.because}\``));
  }
  if (why.kept?.length) out.push("", `Kept from the owner's grants: ${why.kept.map((p) => `\`${p}\``).join(", ")}`);
  if (spec.files_to_change.length > 0) out.push("", "Expected to change:", ...spec.files_to_change.map(code));
  out.push("");
  // Base tests holding a string the spec quotes (design 04-triage, 2026-11-25): allowed, so the change can update them.
  if (spec.pinned_tests?.length) {
    out.push("### Tests that pin this", "These base test files hold a string the spec quotes, so they are allowed to change:", ...spec.pinned_tests.map(code), "");
  }
  out.push("### Risk", `Tier ${tier}: ${spec.tier_reason}`, "");
  if (spec.phases?.length) out.push(...splitSection(spec, spec.phases), "");
  if (o.missing?.length) out.push(...missingSection(o.missing), "");
  if (o.answers?.length) out.push(...answersSection(o.answers), "");
  out.push(footer);
  return out.join("\n");
}

/** A path the companion step added to `allowed_paths`, and the path that caused it. */
export interface AddedPath {
  path: string;
  because: string;
}
