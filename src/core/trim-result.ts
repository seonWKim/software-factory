// How a feature's answer becomes a chat tool result (design 04-chat-agent, 04-chat-status): call_feature's, call_write's and
// the read sent with a question. Its times are made local here, once for every feature, and it is cut to fit.

import { isRecord } from "../shared/is-record.js";
import { localTimes, localWithOffset } from "../shared/plain-words.js";

/** The rows call_feature keeps of each top-level array of a result. */
export const CALL_FEATURE_ROWS = 20;
/** The most characters of a result call_feature answers; a larger one's lists are cut to fewer rows until it fits. */
export const CALL_FEATURE_MAX_CHARS = 16_000;

/** One list of a result: its name (dotted inside an object, "" for the result itself), the rows kept and the rows it had. */
interface ResultList { field: string; rows: unknown[]; total: number }

/**
 * `value`, read at `now`, as a tool's content, `{ ...head, read_at, result, trimmed? }`: its times local, each top-level list cut to its first CALL_FEATURE_ROWS
 * rows, each row to the keys in `fields` when given; over CALL_FEATURE_MAX_CHARS, its largest lists (one inside an
 * object too) lose their last rows until it fits. `trimmed` names each cut list. Null when it is over with no row left.
 */
export function trimResult(head: object, value: unknown, now: Date, fields: readonly string[] = []): object | null {
  const lists: ResultList[] = [];
  const row = (r: unknown) => (fields.length > 0 && isRecord(r) ? Object.fromEntries(Object.entries(r).filter(([k]) => fields.includes(k))) : r);
  const copy = (v: unknown, path: readonly string[]): unknown => {
    if (Array.isArray(v)) {
      const rows = (path.length > 1 ? v : v.slice(0, CALL_FEATURE_ROWS)).map(row);
      lists.push({ field: path.join("."), rows, total: v.length });
      return rows;
    }
    return isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x, [...path, k])])) : v;
  };
  const result = copy(localTimes(value, now), []), read_at = localWithOffset(now.toISOString());
  const size = (v: unknown) => JSON.stringify(v).length;
  for (;;) {
    const trimmed = lists.filter((l) => l.rows.length < l.total).map((l) => ({ field: l.field, shown: l.rows.length, total: l.total }));
    const content = { ...head, read_at, result, ...(trimmed.length > 0 && { trimmed }) };
    let over = size(content) - CALL_FEATURE_MAX_CHARS;
    if (over <= 0) return content;
    const largest = lists.reduce<unknown[]>((a, { rows }) => (size(rows) > size(a) ? rows : a), []);
    if (largest.length === 0) return null;
    while (over > 0 && largest.length > 0) over -= size(largest.pop()) + 1;
  }
}
