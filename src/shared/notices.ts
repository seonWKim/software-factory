// Which notices to send and when (design 07-notifications). Pure: src/core/notifications.ts reads the settings and the store.

import type { StateChange, Timestamp, WorkItem, WorkItemId } from "./types.js";
import { FINISHED_KIND, SUMMARY_KIND, WAIT_KINDS, type NewNotice, type Notice, type NoticeKind } from "./stores/notifications.js";
import { FAILED_PHASES, phaseOf, type PhaseInput } from "./phase.js";

export type WaitKind = (typeof WAIT_KINDS)[number];

/** The ref of an adapter's notices destination (`<adapter type>:notify`): one per adapter in `notify_channels`. */
export const NOTIFY_REF = "notify";

/** Finished notices start here (owner decision 2026-11-12): a close before it raises none. */
export const FINISHED_CUTOVER = "2026-11-12T00:00:00.000Z";

/** How far back each pass reads closes (owner decision 2026-11-12): an older close raises no notice. */
export const FINISHED_LOOKBACK_MS = 7 * 86_400_000;

/** A summary covers several items, so it names none: its work item ID is empty, its wait key `quiet:<window end>`. */
export const SUMMARY_ITEM = "";

export interface NoticeSettings {
  notice_kinds: readonly NoticeKind[];
  /** `HH:MM-HH:MM` in local time; empty: off. */
  quiet_hours: string;
}

/** A waiting item with its state changes, oldest first (none when the caller knew it unchanged since its notice). */
export interface WaitingItem {
  item: Pick<WorkItem, "id" | "stage" | "blocked_on" | "blocked_reason" | "close_reason">;
  changes: readonly Pick<StateChange, "id" | "changes">[];
}

/** A closed item with its state changes, oldest first (none when the caller knew it unchanged since its notice). */
export interface ClosedItem {
  item: Pick<WorkItem, "id" | "stage">;
  changes: readonly Pick<StateChange, "id" | "at" | "changes">[];
}

/** A waiting item's notice kind, from its phase (shared/phase.ts): a spec at its revision limit is a spec to approve too. */
export function noticeKind(it: PhaseInput): WaitKind {
  const p = phaseOf(it);
  if (p === "spec_pending" || p === "max_revisions") return "spec";
  if (p === "merge_pending") return "merge";
  if (FAILED_PHASES.has(p) || p === "max_loops" || p === "recurring_failure") return "failure";
  return "other";
}

/** The ID of the newest state change that set blocked_on to `human`, or null when none did. */
export function waitKey(changes: WaitingItem["changes"]): string | null {
  for (let i = changes.length - 1; i >= 0; i--) if (changes[i]!.changes.blocked_on?.to === "human") return changes[i]!.id;
  return null;
}

/** The newest state change that closed the item, or null when none did. */
export function closeChange(changes: ClosedItem["changes"]): ClosedItem["changes"][number] | null {
  for (let i = changes.length - 1; i >= 0; i--) if (changes[i]!.changes.stage?.to === "CLOSED") return changes[i]!;
  return null;
}

/** The earliest close a pass at `now` notices: the later of the cutover and the lookback. */
export function finishedSince(now: Date): Timestamp {
  return new Date(Math.max(Date.parse(FINISHED_CUTOVER), now.getTime() - FINISHED_LOOKBACK_MS)).toISOString() as Timestamp;
}

/** How a finished notice names the close: completed → merged, rejected → rejected, anything else → dropped. */
export function closeOutcome(close_reason: string | null): "merged" | "rejected" | "dropped" {
  return close_reason === "completed" ? "merged" : close_reason === "rejected" ? "rejected" : "dropped";
}

/** A needs-you notice's one-line reason, from its kind: fixed text, never the item's free text. */
export function waitReason(kind: WaitKind): string {
  return { spec: "spec to approve", merge: "ready to merge", failure: "a run failed", other: "waiting on you" }[kind];
}

export const HHMM = "([01]\\d|2[0-3]):([0-5]\\d)";

export const WINDOW = new RegExp(`^${HHMM}-${HHMM}$`);

/** Minutes after local midnight of the window's start and end, or null when quiet hours are off. Throws on a bad value. */
export function parseQuietHours(value: unknown): { start: number; end: number } | null {
  if (value === "") return null;
  const m = typeof value === "string" ? WINDOW.exec(value) : null;
  if (!m) throw new Error('quiet_hours must be "HH:MM-HH:MM" (24-hour, local time), or "" for off');
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (start === end) throw new Error("quiet_hours must start and end at different times");
  return { start, end };
}

/** The end of the quiet-hours window `now` is in, or null when it is in none (or quiet hours are off). */
export function quietUntil(quiet_hours: string, now: Date): Date | null {
  const w = parseQuietHours(quiet_hours);
  if (w === null) return null;
  const m = now.getHours() * 60 + now.getMinutes();
  const inside = w.start < w.end ? m >= w.start && m < w.end : m >= w.start || m < w.end;
  if (!inside) return null;
  const end = new Date(now.getTime());
  end.setHours(Math.floor(w.end / 60), w.end % 60, 0, 0);
  if (end.getTime() <= now.getTime()) end.setDate(end.getDate() + 1);
  return end;
}

export const summaryKey = (held_until: string) => `quiet:${held_until}`;

/**
 * The notices to write at `now`: one per item whose current wait has none, one per close since `finishedSince(now)`
 * with none (each held to the window's end inside quiet hours, and none for a kind turned off), then one summary per
 * ended window whose held notices have none yet. A wait or close already stored, under any kind, is never noticed
 * again, so an item is noticed once per wait and once per close.
 */
export function decideNotices(input: {
  waiting: readonly WaitingItem[];
  closed?: readonly ClosedItem[];
  stored: readonly Notice[];
  now: Date;
  settings: NoticeSettings;
}): NewNotice[] {
  const { now, settings } = input;
  const at = now.toISOString() as Timestamp;
  // Keyed, so a notice read twice (an item's own and a held one) counts once.
  const byKey = new Map(input.stored.map((n) => [`${n.work_item_id}\n${n.wait_key}`, n]));
  const stored = new Set(byKey.keys());
  const quiet = quietUntil(settings.quiet_hours, now);
  const held = quiet && (quiet.toISOString() as Timestamp);
  const out: NewNotice[] = [];
  for (const { item, changes } of input.waiting) {
    if (item.blocked_on !== "human") continue;
    const key = waitKey(changes);
    if (key === null || stored.has(`${item.id}\n${key}`)) continue;
    const kind = noticeKind(item);
    if (!settings.notice_kinds.includes(kind)) continue;
    out.push({ work_item_id: item.id, wait_key: key, kind, created_at: at, held_until: held, count: 1 });
  }
  const since = finishedSince(now);
  for (const { item, changes } of settings.notice_kinds.includes(FINISHED_KIND) ? (input.closed ?? []) : []) {
    const close = item.stage === "CLOSED" ? closeChange(changes) : null;
    if (close === null || close.at < since || stored.has(`${item.id}\n${close.id}`)) continue;
    out.push({ work_item_id: item.id, wait_key: close.id, kind: FINISHED_KIND, created_at: at, held_until: held, count: 1 });
  }
  const ended = new Map<Timestamp, number>();
  for (const n of byKey.values()) {
    if (n.kind === SUMMARY_KIND || n.held_until === null || n.delivered_at !== null || Date.parse(n.held_until) > now.getTime()) continue;
    ended.set(n.held_until, (ended.get(n.held_until) ?? 0) + 1);
  }
  for (const [held_until, count] of [...ended].sort(([a], [b]) => a.localeCompare(b))) {
    if (stored.has(`${SUMMARY_ITEM}\n${summaryKey(held_until)}`)) continue;
    out.push({ work_item_id: SUMMARY_ITEM, wait_key: summaryKey(held_until), kind: SUMMARY_KIND, created_at: at, held_until: null, count });
  }
  return out;
}

/** Whether the stored notices of `id` show its wait unchanged since: a notice newer than the item's last update. */
export function noticedSince(stored: readonly Notice[], id: WorkItemId, updated_at: Timestamp): boolean {
  return stored.some((n) => n.work_item_id === id && n.created_at >= updated_at);
}
