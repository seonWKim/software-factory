// The chat's digest of the factory (design 04-chat-agent): the capability overview.brief's answer, built from the
// answers the dashboard itself draws: the Tasks page's item rows (items.list with no filter) and the overview's system
// actions. Its Needs-you list takes the rows the page's section takes (the state table's Needs-you group, plus each
// system action) and counts them as the page does, so the chat and the page never disagree. Pure: the capability
// reads, the chat eval passes its fixture. Texts and lists are cut so one answer fits a call_feature result; each list
// carries its total and `trimmed` names a cut one.

import { reasonWords } from "../shared/reason-words.js";
import { groupOf } from "../shared/states.js";
import { shortItemId } from "./local-cli.js";

/** The most rows of the Needs-you list, its system actions, the running items and today's merges. */
export const BRIEF_ROWS = { needs_you: 40, checks: 5, running: 15, merged_today: 10 } as const;
const TITLE_MAX = 60;
const WHY_MAX = 140;

/** What the digest reads of one items.list row. */
export interface BriefItem {
  id: string;
  title: string | null;
  item_phase: string;
  stage: string;
  blocked_on: string | null;
  since: string | null;
  held?: boolean | undefined;
  rank_reason?: string | undefined;
  why: { reason_code?: unknown; params?: unknown };
  need?: { reason?: unknown } | null | undefined;
  commands?: readonly { name?: unknown }[] | undefined;
  merge?: { enabled?: unknown } | null | undefined;
  run: { kind?: unknown; started_at?: unknown } | null;
}

export interface BriefInput {
  as_of: string;
  items: readonly BriefItem[];
  /** The overview's system actions: an alarm, a pause, a migration. */
  system_actions: readonly { text: string; command: string }[];
  /** The items merged since local midnight, newest first. */
  merged: readonly { work_item_id: string; title: string | null; merged_at: string }[];
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const named = (it: { id: string; title: string | null }) => ({ id: shortItemId(it.id), title: cut(it.title ?? "(no title)", TITLE_MAX) });

function countBy(items: readonly BriefItem[], key: (it: BriefItem) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) out[key(it)] = (out[key(it)] ?? 0) + 1;
  return out;
}

/** Why the item waits, in the dashboard's words, with what its row adds: the agent's question, the merge check, or until when it is held. */
function whyOf(it: BriefItem): string {
  const words = reasonWords(String(it.why.reason_code), (it.why.params ?? {}) as Record<string, string | number>);
  const adds = it.held ? it.rank_reason : it.item_phase === "needs_approval" ? null : it.need?.reason;
  return cut(typeof adds === "string" ? `${words} (${adds})` : words, WHY_MAX);
}

/** The digest: counts, the Needs-you list, the running items and today's merges. */
export function overviewBrief({ as_of, items, system_actions, merged }: BriefInput) {
  const trimmed: { field: string; shown: number; total: number }[] = [];
  const first = <T>(rows: readonly T[], max: number, field: string): T[] => {
    if (rows.length > max) trimmed.push({ field, shown: max, total: rows.length });
    return rows.slice(0, max);
  };
  const needs = items.filter((it) => groupOf(it.item_phase) === "needs");
  const held = needs.filter((it) => it.held === true).length;
  const running = items.filter((it) => it.item_phase === "running");
  return {
    as_of,
    counts: { open: items.length, by_stage: countBy(items, (it) => it.stage), by_blocked_on: countBy(items, (it) => it.blocked_on ?? "none") },
    needs_you: {
      total: needs.length - held + system_actions.length,
      held,
      items: first(needs, BRIEF_ROWS.needs_you, "needs_you.items").map((it) => ({
        ...named(it), why: whyOf(it), waiting_since: it.since ?? as_of,
        commands: [...(it.merge?.enabled === true ? ["merge"] : []), ...(it.commands ?? []).map((c) => String(c.name))],
      })),
      checks: first(system_actions, BRIEF_ROWS.checks, "needs_you.checks").map((a) => ({ text: cut(a.text, WHY_MAX), command: cut(a.command, WHY_MAX) })),
    },
    running: {
      total: running.length,
      items: first(running, BRIEF_ROWS.running, "running.items").map((it) => ({ ...named(it), doing: String(it.run?.kind ?? "checks"), since: String(it.run?.started_at ?? it.since ?? as_of) })),
    },
    merged_today: { total: merged.length, items: first(merged, BRIEF_ROWS.merged_today, "merged_today.items").map((m) => ({ ...named({ id: m.work_item_id, title: m.title }), merged_at: m.merged_at })) },
    trimmed,
  };
}
