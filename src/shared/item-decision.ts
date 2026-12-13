// What an item asks its owner to do (design 09-dashboard-item-commands): the advice as a code, the command its one main
// button sends, and the failure behind it. Pure, one rule for every surface: the item API (src/ui/api.ts `decision`)
// computes it, chat.decision passes it on, and the web app words the codes (web/src/views/decision-card.tsx decisionWords). No text
// is written here. primaryOf is the order of a state that has no advice of its own; the Needs you rows read it too.

import { STOP_CHECK_TIMED_OUT } from "./agent-runner.js";

/** What the owner is advised to do; each code has its two sentences in the web catalog (`decide.<code>.*`). */
export type DecisionAdvice = "merge" | "close_plan" | "approve_plan" | "start_run" | "allow_files" | "retry" | "retry_tests" | "revise";

export interface ItemDecisionFields {
  /** The advice, or null for a state whose why sentence says it all, and for an item that does not wait for its owner. */
  advice: DecisionAdvice | null;
  /**
   * The command the one main button sends, always one the item takes from the viewer now; `merge` is the Merge button's.
   * Null when none does what the advice says: at a recurring failure's hold `/revise` does not apply, and a plain Retry
   * is what the advice warns about, so no client fills a Retry there.
   */
  main_action: string | null;
  /** The error code of the failure the advice is about, for its plain words (`failure.<code>.*`); null for any other. */
  failure: string | null;
}

/** The fields of an item API command row (src/ui/commands.ts ItemCommandRow) the rules read. */
export interface DecisionCommand {
  name: string;
  allowed: boolean;
  paths?: readonly string[] | undefined;
  repeated_stop?: boolean | undefined;
  changes_nothing?: boolean | undefined;
}

/** The item API's answer (GET /api/v1/items/:id) as far as the rules read it. */
interface DecisionInput {
  item: { blocked_reason: string | null; why: { reason_code: string; next_actor: string }; merge: { enabled: boolean } };
  commands: readonly DecisionCommand[];
  runs: readonly { status: string; finished_at: string | null; error: { code: string | null; detail: string | null } | null }[];
}

/**
 * The commands a decision's one primary button can be, in the order the state asks for them: Retry last, so a block
 * reason that accepts Approve or Answer never shows Retry first.
 */
const PRIMARY = ["approve", "resolve", "retry"];
/** The main action of an item that stopped the same way three times (`repeated_stop`), in this order, before PRIMARY. */
const AFTER_REPEATS = ["revise", "reject"];

/** The plan at the gate changes no file here (`changes_nothing`): no approval can succeed, so it is closed or planned again. */
export const changesNothing = (commands: readonly DecisionCommand[]): boolean => commands.some((c) => c.changes_nothing);

/** The first of `names`, in their order, among the commands the viewer may send. */
const first = <C extends DecisionCommand>(names: readonly string[], commands: readonly C[]): C | undefined =>
  names.flatMap((n) => commands.filter((c) => c.name === n && c.allowed))[0];

/** The command that allows a permission ask's paths, if the viewer may send it. */
const allowing = <C extends DecisionCommand>(commands: readonly C[]): C | undefined => first(PRIMARY, commands.filter((c) => (c.paths ?? []).length > 0));

/**
 * The command the state asks for, of those the viewer may send: Reject for a plan that changes nothing here
 * (`changes_nothing`); else the one that allows a permission ask's paths; else,
 * on an item that stopped the same way three times (`repeated_stop`), Revise, then Reject; else the first of approve,
 * resolve and retry (PRIMARY order, not the API's), so Retry only when neither other applies.
 */
export function primaryOf<C extends DecisionCommand>(commands: readonly C[]): C | undefined {
  if (changesNothing(commands)) return first(["reject"], commands);
  return allowing(commands) ?? first(AFTER_REPEATS, commands.filter((c) => c.repeated_stop)) ?? first(PRIMARY, commands);
}

/** The error codes of a single failure that the same plan meets again, as the factory's own failure comment says. */
const FAILS_AGAIN: readonly string[] = ["scope_violation"];
/** The holds a plain retry is likely to clear (src/ui/why.ts recurring). */
const RETRY_CLEARS: readonly string[] = ["recurring_stalled", "recurring_rate_limited", "recurring_infra"];

/** The item's last failed run, by its finish time; undefined when none failed. */
export function lastFailedRun<R extends DecisionInput["runs"][number]>(runs: readonly R[]): R | undefined {
  return runs.filter((r) => r.status === "failed" && r.error !== null)
    .reduce<R | undefined>((a, r) => (a === undefined || (r.finished_at ?? "") >= (a.finished_at ?? "") ? r : a), undefined);
}

/**
 * The failure an item waits on: the code its blocked_reason names, else its last failed run's; null for any other wait.
 * A Stop check's timeout is read from the run's detail too: a run may store it as `agent_failed` with the timeout's
 * code at the start of its detail.
 */
function failureOf(d: DecisionInput): string | null {
  if (!/^(recurring|repeated|failed)_/.test(d.item.why.reason_code)) return null;
  const error = lastFailedRun(d.runs)?.error;
  if (error?.detail?.startsWith(`${STOP_CHECK_TIMED_OUT}: `)) return STOP_CHECK_TIMED_OUT;
  return /^run_failed:[^:]+:(.+)$/.exec(d.item.blocked_reason ?? "")?.[1] ?? error?.code ?? null;
}

/** The decision an item asks its owner for, from the item API's own answer; every field null while the owner is not next. */
export function itemDecision(d: DecisionInput): ItemDecisionFields {
  const { why, merge } = d.item;
  const can = (name: string) => first([name], d.commands)?.name ?? null;
  // A claim pause (a missing credential, a refused login) waits for a setting, not for one of the item's commands.
  if (why.next_actor !== "human" || why.reason_code.startsWith("paused_")) return { advice: null, main_action: null, failure: null };
  if (merge.enabled) return { advice: "merge", main_action: "merge", failure: null };
  if (changesNothing(d.commands)) return { advice: "close_plan", main_action: can("reject"), failure: null };
  const asked = allowing(d.commands);
  if (asked) return { advice: "allow_files", main_action: asked.name, failure: null };
  if (can("approve") && (why.reason_code === "spec_pending" || why.reason_code === "rule_of_two")) {
    return { advice: why.reason_code === "spec_pending" ? "approve_plan" : "start_run", main_action: "approve", failure: null };
  }
  const failure = failureOf(d);
  // A test timeout says nothing about the change, however often it came back: Retry, before the repeated failures.
  if (failure === STOP_CHECK_TIMED_OUT && can("retry")) return { advice: "retry_tests", main_action: "retry", failure };
  if (RETRY_CLEARS.includes(why.reason_code) && can("retry")) return { advice: "retry", main_action: "retry", failure };
  if (why.reason_code === "recurring_own" || why.reason_code.startsWith("repeated_") || (failure !== null && FAILS_AGAIN.includes(failure))) {
    return { advice: "revise", main_action: can("revise"), failure };
  }
  return { advice: null, main_action: primaryOf(d.commands)?.name ?? null, failure };
}
