import type { StateChange, Timestamp, WorkItem, WorkItemId } from "../shared/types.js";
import { FAILED_PHASES, type PhaseInput, phaseOf } from "../shared/phase.js";
import type { NoticeKind } from "../shared/stores/notifications.js";
import { NOTICE_KINDS } from "../shared/stores/notifications.js"; import { parseQuietHours } from "../shared/notices.js";

/**
 * Owner notices (design 09-notifications): one stored notice per wait, a wait being the state change that set an
 * item's blocked_on to `human`, and one per close (`finished`), keyed on the close state change. Pure: what to write
 * is decided here from the items' state changes, the stored notices, the time and the settings; the notifications
 * unit writes it, and the shell and the `notify_channels` adapters deliver it.
 */

/** `notify_channels`: distinct non-empty names (whether each is a source plugin is checked where the registry is). */
export function parseNotifyChannels(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((c) => typeof c === "string" && c.trim() !== "") || new Set(value).size !== value.length) {
    throw new Error("notify_channels must be a list of distinct source plugin names, e.g. [\"slack\"], or [] for none");
  }
  return value as string[];
}

/** The `quiet_hours` setting as written, once checked. Throws on a bad value. */
export function quietHoursSetting(value: unknown): string {
  parseQuietHours(value);
  return value as string;
}

/** Each kind listed once, every one a known kind. Throws on a bad value. */
export function parseNoticeKinds(value: unknown): NoticeKind[] {
  const known = NOTICE_KINDS as readonly unknown[];
  if (!Array.isArray(value) || !value.every((k) => known.includes(k)) || new Set(value).size !== value.length) {
    throw new Error(`notice_kinds must be a list of distinct kinds from ${NOTICE_KINDS.join(", ")}`);
  }
  return value as NoticeKind[];
}

