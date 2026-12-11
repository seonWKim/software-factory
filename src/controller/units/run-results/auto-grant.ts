// An implement run's needs_human ask the controller answers itself, once per item (design 05-restarts): test paths
// only (decided 2026-11-15) or a few ordinary files (2026-11-19, src/core/auto-grant.ts fewOrdinaryPaths), the owner's `/retry +paths` applied by the controller; or paths already allowed only
// (decided 2026-11-16: a ratchet list or a path under allowed_paths), a plain retry that says they are allowed. A
// checks_failed run's failing test files that quote text the branch removed get the same once-per-item grant (checksGrant, 2026-11-25).
// Annotated gate files on a tier 3 or above item get a gate grant, counted apart, at most 3 files per item (gateGrant, design 03-risk, 2026-12-05).
// Kept out of run-results.unit.ts, which may not grow (file budget); the path check (src/core/auto-grant.ts) is
// reached through the live settings, so no new legacy import. Each grant's transition carries its `auto_grant`
// Activity row (design 08-schedules-actions), written in the transition's transaction.

import { parseAnnotationLine } from "../../../shared/companion-annotations.js";
import { activityOf, transcriptRef } from "../../background-jobs.js";
import type { Ctx } from "../context.js";
import { type Decision, type Run, type WipRef, type WorkItem, SYSTEM, footerAfter, keptWip, retry } from "../support.js";
import type { needsHuman } from "./notices.js";

type Stop = Parameters<typeof needsHuman>;
type Change = Awaited<ReturnType<Ctx["k"]["reader"]["listStateChanges"]>>[number];
/** An ask's paths: every one it named (`named`), those no allowed path covers (`asked`), and the owner's reply for them. */
export type Ask = { named: readonly string[]; asked: readonly string[]; reply: string | null };

/** The state change detail key that marks a retry the controller applied itself. */
export const AUTO_GRANT = "auto_grant";
/** At most this many automatic grants per item, of either kind; a later ask waits on the owner. Gate grants are counted apart. */
const MAX_AUTO_GRANTS = 1;
/** The state change detail key that marks a gate grant (design 03-risk, 2026-12-05); the merge review lists these. */
export const GATE_GRANT = "gate_grant";
/** Gate grants need an item at this tier or above: its merge waits for the owner anyway. */
const MIN_GATE_TIER = 3;
/** At most this many gate files per item, counting the files of its earlier gate grants. */
const MAX_GATE_FILES = 3;

const isGateGrant = (g: Pick<Change, "detail">): boolean => g.detail?.[GATE_GRANT] === true;

/** The automatic grants among an item's stored state changes, oldest first. */
export function autoGrants<C extends Pick<Change, "reason" | "detail">>(changes: readonly C[]): C[] {
  return changes.filter((c) => c.reason === "retry_requested" && c.detail?.[AUTO_GRANT] === true);
}

/** `auto_grant_test_paths` for `project`: its own value where it has one, else the global one. */
function switchedOn(c: Ctx, project: string): boolean {
  const r = c.k.live.resolved();
  return (r.projects[project]?.auto_grant_test_paths ?? r.global.auto_grant_test_paths).value === true;
}

/**
 * The grant for `stopped` (the item as the needs-human block would leave it), with the system actor, in the
 * transition that acknowledges the run, when the switch is on and the item had none yet: an ask whose every path is
 * a test file off the gate list gets them widened as `/retry +paths` widens them; an ask whose every path is covered
 * already is retried with no widening and a note naming them as allowed. Counted from the stored state changes, so a
 * restart or another worker sees it. undefined: ask the owner as before. null: this run's grant is stored already
 * (another worker applied it), so nothing changes and no owner comment is posted.
 */
export async function autoGrant(c: Ctx, stopped: Stop[1], run: Stop[2], ask: Ask, tokens: number): Promise<Decision | undefined> {
  const all = autoGrants(await c.k.reader.listStateChanges(stopped.id));
  if (all.some((g) => g.detail?.run_id === run.id)) return null;
  const gate = await gateGrant(c, stopped, run, ask, tokens, all.filter(isGateGrant));
  if (gate) return gate;
  if (all.filter((g) => !isGateGrant(g)).length >= MAX_AUTO_GRANTS) return undefined;
  const covered = ask.named.length > 0 && ask.asked.length === 0;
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

/** The paths a stored grant widened (`added_paths`, a JSON list); none when it is missing or malformed. */
function addedPaths(g: Pick<Change, "detail">): string[] {
  try {
    const v: unknown = JSON.parse(String(g.detail?.added_paths ?? "[]"));
    return Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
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

/** A test file the worker found grantable on `checks_failed` (implement-checks.ts grantTests), with the removed text it quotes. */
type GrantTest = { file: string; quotes: string[] };

/** The `grant_tests` of a failed implement run's outcome, when it has a well-formed list; else none. */
function grantTests(run: Run): GrantTest[] {
  const v = run.outcome?.status === "failed" ? (run.outcome as { grant_tests?: unknown }).grant_tests : undefined;
  if (!Array.isArray(v)) return [];
  const ok = v.every((g) => typeof g?.file === "string" && Array.isArray(g.quotes) && g.quotes.length > 0 && g.quotes.every((q: unknown) => typeof q === "string"));
  return ok ? (v as GrantTest[]) : [];
}

/**
 * The checks grant (design 04-pre-push-gates, 2026-11-25): a `checks_failed` implement run whose every failing test
 * file is outside allowed_paths and quotes text the branch diff removed (`grant_tests`) gets those files once, as
 * `/retry +paths` widens them, when auto_grant_test_paths is on for the project, every file is a test path
 * (testPathsOnly) and the item had no automatic grant yet (MAX_AUTO_GRANTS, shared with the needs-human grant). The
 * retry starts a new step, so the granted run is not counted toward repeated_failure. undefined: retry or block as
 * before. null: this run's grant is stored already.
 */
export async function checksGrant(c: Ctx, it: WorkItem, run: Run): Promise<Decision | undefined> {
  const tests = grantTests(run), files = tests.map((g) => g.file);
  if (files.length === 0) return undefined;
  const grants = autoGrants(await c.k.reader.listStateChanges(it.id));
  if (grants.some((g) => g.detail?.run_id === run.id)) return null;
  if (grants.filter((g) => !isGateGrant(g)).length >= MAX_AUTO_GRANTS || !switchedOn(c, it.project) || !c.k.live.testPathsOnly(files)) return undefined;
  const stopped: WorkItem = { ...it, blocked_on: "human", blocked_reason: "run_failed:implement:checks_failed" };
  const note = `${files.join(", ")} granted automatically because the checks failed only in test files that quote text this change removed (auto_grant_test_paths)`;
  // The implementer runs again on the kept commits (`continue`, design 05-restart-asks), not only the push retry's fix step.
  const kept = keptWip(run), wip = kept && ({ ...kept, continue: true } as WipRef);
  const d = retry(stopped, SYSTEM, "implement", note, c.unit("commands").widen(stopped, files), (k) => c.unit("run-results").kindLabel(k), wip);
  if (!d || "refuse" in d) return undefined;
  const failed = run.outcome?.status === "failed" ? run.outcome.detail.split(" after one fix step")[0]!.trim() : "";
  const body = [
    "## Factory: failing tests granted automatically",
    "",
    `The implement run's checks failed${failed ? ` (${failed})` : ""}, also after one fix step. Every failing test file is outside the allowed paths and quotes text this change removed, so the factory allowed them itself:`,
    "",
    ...tests.map((g) => `- \`${g.file}\` quotes ${g.quotes.map((q) => `"${q}"`).join(", ")}`),
    "",
    `Granted automatically (\`auto_grant_test_paths\`). The implementer runs again to update them; the review checks that the edits there only follow the change. ${ONCE}`,
    "",
    footerAfter(stopped, d.patch),
  ].join("\n");
  if (!(await c.k.d.scanner.scan("comment", body)).clean) return undefined;
  await c.unit("outbox").comment(stopped, `auto-grant:${run.id}`, body);
  c.k.d.log.info("failing test files granted automatically because they quote text the change removed", { work_item_id: it.id, run_id: run.id, paths: files.join(" ") });
  const activity = activityOf("auto_grant", { subject: it.id, outcome: "granted", reason: note, ref: transcriptRef(it.id, run.id) });
  return { ...d, detail: { ...d.detail, run_id: run.id, error_code: "checks_failed", [AUTO_GRANT]: true }, ack_run: run.id, activity };
}

const ONCE = "This happens once per item: a later ask waits for you.";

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
      `Granted automatically because ${why} (\`auto_grant_test_paths\`): ${asked.map((p) => `\`${p}\``).join(", ")}. The implementer runs again; the review checks that the edits there only follow the change. ${ONCE}`,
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
      `The implement run stopped and asked for paths the factory already allows, so it runs again with a note saying so; the allowed paths are unchanged. ${ONCE}`,
      "",
      allowed,
    ],
  };
}
