
import { reasonWords } from "../../../shared/reason-words.js";
import { changeReasonWords, stageWords } from "./reason-words.js";

/** What a line reads of one row of the dashboard's list (`ListRow` in ui/list.ts). */
interface StatusRow {
  item: { id: string; title: string | null; blocked_reason: string | null };
  label: string;
  /** Why the item waits: a reason code and the values its sentence names (ui/why.ts). */
  why: { reason_code: string; params: Readonly<Record<string, string | number>> };
}

/** What the owner line reads: the dashboard's Needs-you count (needsYouCount) and the text of each system action (systemActions). */
interface OwnerInput {
  count: number;
  actions: readonly string[];
}

/** The 8 hex characters after `wi_` (as `shortItemId` in core/local-cli.ts, which a feature may not import); any other ID as it is. */
const shortId = (id: string): string => /^wi_([0-9a-f]{8})/.exec(id)?.[1] ?? id;

/** The last line: what needs the owner (the dashboard's Needs you), or that nothing does. Items waiting are counted, the system actions named. */
export function ownerLine({ count, actions }: OwnerInput): string {
  if (count === 0) return "Nothing needs you";
  const items = count - actions.length;
  return `Needs you (${count}): ${[...actions, ...(items > 0 ? [`${items} work ${items === 1 ? "item" : "items"}`] : [])].join(", ")}`;
}

/** One line per item: its short ID, title, the dashboard's state words, and the blocked reason in the dashboard's words when there is one; then the owner line. */
export function statusLines(rows: readonly StatusRow[], owner: OwnerInput): string[] {
  const lines = rows.length === 0 ? ["no work items"] : rows.map(({ item, label, why }) => {
    const reason = item.blocked_reason ? reasonWords(why.reason_code, why.params) : null;
    return `${shortId(item.id)}  ${item.title || "(no title)"}  ${reason ? `${label}: ${reason}` : label}`;
  });
  return [...lines, ownerLine(owner)];
}

/** What a trail line reads of one state change (`StateChange` in shared/types). */
interface TrailChange {
  id?: string;
  at: string;
  /** Who made the change (`Actor` in shared/types): a person reads as "you", anything else as "the factory". */
  actor: { kind: string };
  reason: string;
  changes: { stage?: { from: unknown; to: unknown } };
}

/** What the trail reads of the item and its verdicts (`Verdict` in shared/types), linked to a change by `state_change_id`. */
interface TrailInput {
  title: string | null;
  id: string;
  verdicts?: readonly { state_change_id: string; verdict: string }[];
  /** The item's token cost; a last "Tokens used" line shows when it is above 0. */
  token_cost?: number;
}

/** The dashboard's rule for a token count (`tokens` in web/src/lib/format.ts): 1.2M, 29.3k, or the whole number below 1000. */
function tokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

const TIME = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** The heading, then one line per state change of one item: local time, stage in words (new / from → to / no change) and the reason in words. */
export function trailLines(changes: readonly TrailChange[], { title, id, verdicts = [], token_cost = 0 }: TrailInput): string[] {
  const tail = token_cost > 0 ? [`Tokens used: ${tokenCount(token_cost)}`] : [];
  const heading = `${title || "(no title)"} (${shortId(id)})`;
  if (changes.length === 0) return [heading, "no state changes", ...tail];
  const rows = changes.map(({ id: cid, at, actor, reason, changes: c }) => {
    const verdict = verdicts.find((v) => v.state_change_id === cid)?.verdict;
    const words = changeReasonWords(reason, actor);
    return [TIME.format(new Date(at)), stageWords(c.stage), verdict ? `${words}: ${verdict}` : words];
  });
  const widths = [0, 1].map((col) => Math.max(...rows.map((r) => r[col]!.length)));
  return [heading, ...rows.map(([t, s, r]) => `${t!.padEnd(widths[0]!)}  ${s!.padEnd(widths[1]!)}  ${r}`), ...tail];
}
