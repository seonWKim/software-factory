// An implement run's needs_human ask the controller answers itself, up to MAX_AUTO_GRANTS times per item and
// MAX_ORDINARY_FILES ordinary files in all, test files not counted (design 05-restart-asks, 2026-12-11): test paths
// only (decided 2026-11-15) or a few ordinary files (2026-11-19, src/core/auto-grant.ts fewOrdinaryPaths), the owner's `/retry +paths` applied by the controller; or paths already allowed only
// (decided 2026-11-16: a ratchet list or a path under allowed_paths), a plain retry that says they are allowed. The
// implement run's in-run grant of failing test files (worker implement-checks.ts inRunGrant, 2026-12-05) shares the budget.
// Annotated gate files on a tier 3 or above item get a gate grant, counted apart, at most 3 files per item (gateGrant, design 03-risk, 2026-12-05).
// Kept out of run-results.unit.ts, which may not grow (file budget); the path check (src/core/auto-grant.ts) is
// reached through the live settings, so no new legacy import. Each grant's transition carries its `auto_grant`
// Activity row (design 08-schedules-actions), written in the transition's transaction.

import { parseAnnotationLine } from "../../../shared/companion-annotations.js";
import { isCovered } from "../../../shared/policy.js";
import { activityOf, transcriptRef } from "../../background-jobs.js";
import type { Ctx } from "../context.js";
import { type Decision, SYSTEM, footerAfter, keptWip, retry } from "../support.js";
import type { needsHuman } from "./notices.js";

type Stop = Parameters<typeof needsHuman>;
type Change = Awaited<ReturnType<Ctx["k"]["reader"]["listStateChanges"]>>[number];
/** An ask's paths: every one it named (`named`), those no allowed path covers (`asked`), and the owner's reply for them. */
export type Ask = { named: readonly string[]; asked: readonly string[]; reply: string | null };

/** The state change detail key that marks a retry the controller applied itself. */
export const AUTO_GRANT = "auto_grant";
/** At most this many automatic grants per item, of any kind (the in-run grant too); a later ask waits on the owner. Gate grants are counted apart. */
const MAX_AUTO_GRANTS = 3;
/** At most this many ordinary files added across an item's automatic grants; test files and a covered-path requeue add none, gate files are counted apart. */
const MAX_ORDINARY_FILES = 6;
/** The state change reason of the worker's in-run grant (design 04-pre-push-gates, 2026-12-05), which widens a running item. */
export const IN_RUN_GRANT = "paths_auto_granted";
/** The state change detail key that marks a gate grant (design 03-risk, 2026-12-05); the merge review lists these. */
export const GATE_GRANT = "gate_grant";
/** Gate grants need an item at this tier or above: its merge waits for the owner anyway. */
const MIN_GATE_TIER = 3;
/** At most this many gate files per item, counting the files of its earlier gate grants. */
const MAX_GATE_FILES = 3;

const isGateGrant = (g: Pick<Change, "detail">): boolean => g.detail?.[GATE_GRANT] === true;

/** The automatic grants among an item's stored state changes, oldest first: the controller's retries and the in-run grants. */
export function autoGrants<C extends Pick<Change, "reason" | "detail">>(changes: readonly C[]): C[] {
  return changes.filter((c) => (c.reason === "retry_requested" || c.reason === IN_RUN_GRANT) && c.detail?.[AUTO_GRANT] === true);
}

/** `auto_grant_test_paths` for `project`: its own value where it has one, else the global one. */
function switchedOn(c: Ctx, project: string): boolean {
  const r = c.k.live.resolved();
  return (r.projects[project]?.auto_grant_test_paths ?? r.global.auto_grant_test_paths).value === true;
}

/**
 * The grant for `stopped` (the item as the needs-human block would leave it), with the system actor, in the
 * transition that acknowledges the run, when the switch is on and the item is within its budget (withinBudget): an ask whose every path is
 * a test file off the gate list gets them widened as `/retry +paths` widens them; an ask whose every path is covered
 * already is retried with no widening and a note naming them as allowed. Counted from the stored state changes, so a
 * restart or another worker sees it. undefined: ask the owner as before. null: this run's grant is stored already
 * (another worker applied it), so nothing changes and no owner comment is posted.
 */
export async function autoGrant(c: Ctx, stopped: Stop[1], run: Stop[2], ask: Ask, tokens: number): Promise<Decision | undefined> {
  const all = autoGrants(await c.k.reader.listStateChanges(stopped.id));
  if (all.some((g) => g.reason === "retry_requested" && g.detail?.run_id === run.id)) return null;
  const gate = await gateGrant(c, stopped, run, ask, tokens, all.filter(isGateGrant));
  if (gate) return gate;
  const covered = ask.named.length > 0 && ask.asked.length === 0;
  if (!withinBudget(all.filter((g) => !isGateGrant(g)), ask.asked, (p) => c.k.live.testPathsOnly([p]))) return undefined;
  if (covered ? !switchedOn(c, stopped.project) : !ask.reply || !c.k.live.autoGrantable(stopped.project, ask.asked)) return undefined;
  const t = covered ? coveredTexts(ask.named) : testTexts(ask.asked, ask.reply!, c.k.live.testPathsOnly(ask.asked));
  const d = retry(stopped, SYSTEM, "implement", t.note, covered ? null : c.unit("commands").widen(stopped, ask.asked), (k) => c.unit("run-results").kindLabel(k), keptWip(run));
  if (!d || "refuse" in d) return undefined;
  const body = [...t.body, "", footerAfter(stopped, d.patch)].join("\n");
  if (!(await c.k.d.scanner.scan("comment", body)).clean) return undefined;
  await c.unit("outbox").comment(stopped, `auto-grant:${run.id}`, body);
  c.k.d.log.info(t.log, { work_item_id: stopped.id, run_id: run.id, paths: (covered ? ask.named : ask.asked).join(" ") });
  const activity = activityOf("auto_grant", { subject: stopped.id, outcome: "granted", reason: t.note, ref: transcriptRef(stopped.id, run.id) });
  return { ...d, patch: { ...d.patch, token_cost: tokens }, detail: { ...d.detail, run_id: run.id, [AUTO_GRANT]: true }, ack_run: run.id, activity };
}

/**
 * Whether one more grant adding `asked` keeps the item within MAX_AUTO_GRANTS grants and MAX_ORDINARY_FILES ordinary
 * files, given its `earlier` ones. Test files (`isTest`) add nothing to the file total (owner decision, 2026-12-11).
 */
function withinBudget(earlier: readonly Change[], asked: readonly string[], isTest: (path: string) => boolean): boolean {
  return earlier.length < MAX_AUTO_GRANTS && new Set([...earlier.flatMap(addedPaths), ...asked].filter((p) => !isTest(p))).size <= MAX_ORDINARY_FILES;
}

/** The paths a stored grant widened (`added_paths`, a JSON list); none when it is missing or malformed. */
export function addedPaths(g: Pick<Change, "detail">): string[] {
  try {
    const v: unknown = JSON.parse(String(g.detail?.added_paths ?? "[]"));
    return Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The paths granted on an item (every stored change with `added_paths`, whoever made it) that a new spec's `allowed`
 * does not cover, in grant order, each once: a re-triage keeps them (design 04-triage, 2026-12-13).
 */
export function keptGrants(changes: readonly Pick<Change, "detail">[], allowed: readonly string[]): string[] {
  return [...new Set(changes.flatMap(addedPaths))].filter((p) => !isCovered(p, allowed));
}

/** Whether `path` on the base branch carries a companion annotation; false when the sandbox cannot read it. */
async function annotated(c: Ctx, path: string): Promise<boolean> {
  const { repo } = c.k.live.config();
  try {
    const file = await c.k.d.sandbox?.readLocalFile?.({ repo: repo.path, ref: repo.base_branch, path });
    return !!file && file.text.split("\n").some((line) => parseAnnotationLine(path, line) !== null);
  } catch (err) {
    c.k.d.log.warn("could not read a gate file from the base branch", { path, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/**
 * The gate grant (design 03-risk, owner decision 2026-12-05): an ask whose every path is a gate file the grant may
 * take (gateGrantable: never guard code, permission or tool definitions, prompts or tests/architecture/), on an item at
 * MIN_GATE_TIER or above, each file carrying a companion annotation on the base branch, and at most MAX_GATE_FILES gate
 * files together with the item's earlier gate grants (`earlier`), gets them widened as `/retry +paths` widens them,
 * when auto_grant_test_paths is on. Counted apart from MAX_AUTO_GRANTS. The merge still waits for the owner, whose
 * merge review lists each gate grant. undefined: not a gate grant.
 */
async function gateGrant(c: Ctx, stopped: Stop[1], run: Stop[2], ask: Ask, tokens: number, earlier: readonly Change[]): Promise<Decision | undefined> {
  if (!ask.reply || (stopped.tier ?? 0) < MIN_GATE_TIER || !switchedOn(c, stopped.project) || !c.k.live.gateGrantable(ask.asked)) return undefined;
  const before = new Set(earlier.flatMap(addedPaths));
  if (new Set([...before, ...ask.asked]).size > MAX_GATE_FILES) return undefined;
  for (const p of ask.asked) if (!(await annotated(c, p))) return undefined;
  const files = ask.asked.map((p) => `\`${p}\``).join(", ");
  const note = `${ask.asked.join(", ")} granted automatically because each is an annotated gate file on a tier ${stopped.tier} item (gate grant, auto_grant_test_paths)`;
  const d = retry(stopped, SYSTEM, "implement", note, c.unit("commands").widen(stopped, ask.asked), (k) => c.unit("run-results").kindLabel(k), keptWip(run));
  if (!d || "refuse" in d) return undefined;
  const body = [
    "## Factory: gate files granted automatically",
    "",
    `The implement run stopped and asked for gate files outside the allowed paths. Each carries a companion annotation and this item is tier ${stopped.tier}, so its merge waits for you anyway; the factory applied this itself:`,
    "",
    "```", ask.reply, "```",
    "",
    `Granted automatically as a gate grant (\`auto_grant_test_paths\`): ${files}. Gate files granted on this item: ${before.size + ask.asked.filter((p) => !before.has(p)).length} of ${MAX_GATE_FILES}. The merge review lists every gate grant; the merge still waits for you.`,
    "",
    footerAfter(stopped, d.patch),
  ].join("\n");
  if (!(await c.k.d.scanner.scan("comment", body)).clean) return undefined;
  await c.unit("outbox").comment(stopped, `auto-grant:${run.id}`, body);
  c.k.d.log.info("gate files granted automatically because each is annotated on a tier 3 or above item", { work_item_id: stopped.id, run_id: run.id, paths: ask.asked.join(" ") });
  const activity = activityOf("auto_grant", { subject: stopped.id, outcome: "granted", reason: note, ref: transcriptRef(stopped.id, run.id) });
  return { ...d, patch: { ...d.patch, token_cost: tokens }, detail: { ...d.detail, run_id: run.id, [AUTO_GRANT]: true, [GATE_GRANT]: true }, ack_run: run.id, activity };
}

const BUDGET = `Up to ${MAX_AUTO_GRANTS} automatic grants happen per item, at most ${MAX_ORDINARY_FILES} of their files ordinary (test files do not count): a later ask waits for you.`;

/**
 * The retry note, the comment lines and the log line of a grant: test paths only (`tests`), or a few ordinary files
 * (fewOrdinaryPaths, since 2026-11-19), which saves a trip back to triage for a plan that missed a file.
 */
function testTexts(asked: readonly string[], reply: string, tests: boolean) {
  const why = tests ? "the ask named test paths only" : "the ask named a few ordinary files";
  return {
    note: `${asked.join(", ")} granted automatically because ${why} (auto_grant_test_paths)`,
    log: `${tests ? "test paths" : "files"} granted automatically because ${why}`,
    body: [
      `## Factory: ${tests ? "test paths" : "files"} granted automatically`,
      "",
      `The implement run stopped and asked for paths outside the allowed paths. ${tests ? "Every path it named is a test file" : "It named a few files"} and none is on the gate list, so the factory applied this itself:`,
      "",
      "```", reply, "```",
      "",
      `Granted automatically because ${why} (\`auto_grant_test_paths\`): ${asked.map((p) => `\`${p}\``).join(", ")}. The implementer runs again; the review checks that the edits there only follow the change. ${BUDGET}`,
    ],
  };
}

/** The retry note, the comment lines and the log line of an ask whose every path was allowed already. */
function coveredTexts(named: readonly string[]) {
  const allowed = `already allowed: ${named.join(", ")}`;
  return {
    note: `${allowed}. Each is under the allowed paths or is a ratchet list: known-violations lists are always editable to shrink (never to grow). Edit them and go on without asking.`,
    log: "needs-human ask requeued because every path it named is already allowed",
    body: [
      "## Factory: the asked paths are already allowed",
      "",
      `The implement run stopped and asked for paths the factory already allows, so it runs again with a note saying so; the allowed paths are unchanged. ${BUDGET}`,
      "",
      allowed,
    ],
  };
}
