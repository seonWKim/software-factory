// The merges of a window, by merge time (design 04-chat-agent): the one read behind overview.brief's merged_today and
// items.merged, so both count the same merges. An older merge whose item was touched later is not in the window.

import type { FactoryStore } from "../interfaces/factory-store.js";
import type { MergeEvaluation } from "../shared/stores/merge-evaluation.js";
import type { Timestamp } from "../shared/types.js";
import { whenText } from "../shared/plain-words.js";

/** The merge records at or after `since`, newest first. */
export async function mergesSince(store: Pick<FactoryStore, "listMergeEvaluations">, since: Date): Promise<MergeEvaluation[]> {
  return (await store.listMergeEvaluations(since.toISOString() as Timestamp)).reverse();
}

/** The window's answer as one sentence, with its start in local words: "5 items merged in the last 2 hours, since today 04:30." */
export function mergedSays(total: number, hours: number, since: Date, now: Date): string {
  const minutes = Math.round(hours * 60);
  const [n, unit] = minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  const from = whenText(since.toISOString(), now).replace(/ \(.*$/, "");
  return `${total === 0 ? "No item" : `${total} item${total === 1 ? "" : "s"}`} merged in the last ${n === 1 ? unit : `${n} ${unit}s`}, since ${from}.`;
}
