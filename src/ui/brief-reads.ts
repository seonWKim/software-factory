// The store reads of the chat's digest that no page's answer holds (design 04-chat-agent): the last full test runs on
// main (design 03-main-checks: a pass is the stored green base, a failure the red_main alert) and which items passed review.
// Reads only; src/core/overview-brief.ts words them.

import type { MainRuns } from "../core/overview-brief.js";
import type { Alert, FactoryStore } from "../interfaces/factory-store.js";
import { REVERTED_TO_GREEN } from "../shared/alerts.js";
import type { SqlDriver } from "../state/index.js";
import type { Run, WorkItemId } from "../shared/types.js";
import { redMainDetail, redMainSha } from "./alarms.js";

const ALERTS_READ = 500;

/**
 * The newest full test run on main that passed and the newest that failed. A red_main alert of a check the host could
 * not run (`checks_env`) is no result, nor is one whose merge was reverted with the checks passing after it (the green
 * base holds that pass). No green base is read with `project` null (none stored yet) or a store with no SQL.
 */
export async function readMainRuns(store: Pick<FactoryStore, "listAlerts">, db: SqlDriver | null, project: string | null): Promise<MainRuns> {
  const { GreenBaseStore } = await import("../controller/units/local-merge/green-base.js");
  const [green, alerts] = await Promise.all([
    project === null || db === null ? null : new GreenBaseStore(db, () => "").last(project), store.listAlerts({ limit: ALERTS_READ }),
  ]);
  const red = alerts.find((a) => a.pattern === "red_main" && a.error_code === "red_main" && !redMainDetail(a).text?.endsWith(REVERTED_TO_GREEN));
  return { green, red: red === undefined ? null : redOf(red) };
}

const redOf = (a: Alert): NonNullable<MainRuns["red"]> => ({
  sha: redMainSha(a), at: a.created_at, open: a.dismissed_at === undefined || a.dismissed_at < a.created_at, failing_tests: redMainDetail(a).output?.failing_tests ?? [],
});

/** The items of `ids` whose newest code review passed, with no build run stored after it: a conflict fix after it keeps the pass. */
export async function readPassedReview(store: Pick<FactoryStore, "listRunsOfItems">, ids: readonly WorkItemId[]): Promise<Set<string>> {
  const passed = new Set<string>();
  for (const r of ids.length === 0 ? [] : await store.listRunsOfItems(ids)) { // by item, oldest first
    const verdict = reviewVerdict(r);
    if (verdict === "pass") passed.add(r.work_item_id);
    else if (verdict !== null || r.kind === "implement") passed.delete(r.work_item_id);
  }
  return passed;
}

/** A succeeded code review's verdict; null for another run, and for a screenshot review (its data holds no `review`). */
function reviewVerdict(r: Run): string | null {
  if (r.kind !== "review" || r.outcome?.status !== "succeeded") return null;
  const review = r.outcome.data.review as { verdict?: unknown } | null | undefined;
  return review == null ? null : String(review.verdict);
}
