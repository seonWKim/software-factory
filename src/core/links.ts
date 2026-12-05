// The generic shape of revert and fix-forward links (design §6), shared by every forge's `parseLinks`. A forge says
// what one of its change refs looks like; these helpers find the git revert body, the `Revert` subject and the
// `Fixes` / `Follow-up to` keywords around it, and the work item IDs a new item names as a cause. No store: the
// controller looks the shas, refs and IDs up.

/** Shas from `This reverts commit <sha>` anywhere in the message (what `git revert` writes), lowercased, in order. */
export function revertedShas(message: string): string[] {
  return unique([...message.matchAll(/This reverts commit ([0-9a-f]{7,40})\b/gi)].map((m) => m[1]!.toLowerCase()));
}

/** The message's first line, trimmed. */
export function subjectOf(message: string): string {
  return (message.split(/\r?\n/, 1)[0] ?? "").trim();
}

/** Whether a subject says it is a revert: it starts with `Revert`. */
export function isRevertSubject(subject: string): boolean {
  return /^revert\b/i.test(subject);
}

/**
 * The change refs named by `Fixes <ref>` or `Follow-up to <ref>` (also `Follow up to`), case-insensitive, in order of
 * first mention. `ref` is the forge's pattern for one change ref, its first group the ref itself.
 */
export function fixReferences(text: string, ref: RegExp): string[] {
  const re = new RegExp(`(?<![\\w-])(?:fixes|follow[- ]up to)\\s+${ref.source}`, "gi");
  return unique([...text.matchAll(re)].map((m) => m[1]!));
}

/** One work item ID in text: `wi_` and 8 to 32 lowercase hex characters (a short ID or the full one). */
const WORK_ITEM_ID = /(wi_[0-9a-f]{8,32})(?![\w-])/;

/** Whether `s` is a whole work item ID in that form, such as the part of a `factory/wi_<id>` branch after its prefix. */
export function isWorkItemIdText(s: string): boolean {
  return new RegExp(`^${WORK_ITEM_ID.source}$`).test(s);
}

/**
 * The work item IDs named as the cause by `since wi_<id>`, `Fixes wi_<id>` or `regression from wi_<id>`,
 * case-insensitive keywords, in order of first mention. Works with no forge: the item ID is the factory's own.
 */
export function fixWorkItemIds(text: string): string[] {
  const re = new RegExp(`(?<![\\w-])(?:since|fixes|regression from)\\s+${WORK_ITEM_ID.source}`, "gi");
  return unique([...text.matchAll(re)].map((m) => m[1]!).filter(isWorkItemIdText));
}

export function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
