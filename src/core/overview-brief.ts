// The chat's digest of the factory (design 04-chat-agent): the capability overview.brief's answer, built from the
// answers the dashboard itself draws: the Tasks page's item rows (items.list with no filter) and the overview's system
// actions. Its Needs-you lists take the rows the page's section takes (the state table's Needs-you group, plus each
// system action) and count them as the page does, so the chat and the page never disagree. Every number explains
// itself: each part that adds, leaves out or compares numbers `says` so in a sentence made here, so the model repeats
// facts and never does arithmetic. Texts are the owner's words (the plan, waiting for another item), with times in local
// words and no store words or full ids. Pure: the capability reads, the chat eval passes its fixture. Texts and lists
// are cut so one answer fits a call_feature result, but never an alarm's: its figures come last, and one cut off
// changes what the others mean. Each list carries its total and `trimmed` names a cut one.

import { loadWords, type HostLoad, type MemorySample } from "../shared/host-load.js";
import { whenText } from "../shared/plain-words.js";
import { reasonWords } from "../shared/reason-words.js";
import { STATES, groupOf } from "../shared/states.js";
import { shortItemId } from "./local-cli.js";

/** The most rows of each list. */
export const BRIEF_ROWS = { now: 40, later: 15, alarms: 5, passed_review: 10, running: 10, problems: 8, next: 12, waiting: 12, merged_today: 10 } as const;
const TITLE_MAX = 60;
const WHY_MAX = 140;
const TESTS_MAX = 5;
/** The most names of failing tests a red_main alert keeps (red-main.ts RedMainOutput). */
const TESTS_KEPT = 10;

/** What the digest reads of one items.list row. */
export interface BriefItem {
  id: string;
  title: string | null;
  item_phase: string;
  stage: string;
  since: string | null;
  parent_id?: string | null | undefined;
  held?: boolean | undefined;
  why: { reason_code?: unknown; params?: unknown };
  need?: { reason?: unknown } | null | undefined;
  merge?: { enabled?: unknown; reason?: unknown } | null | undefined;
  run: { kind?: unknown; status?: unknown; started_at?: unknown; position?: unknown } | null;
}

/** The last full test runs on main: the newest that passed and the newest that failed (with its alarm still open or closed). */
export interface MainRuns {
  green: { sha: string; at: string } | null;
  red: { sha: string; at: string; open: boolean; failing_tests: readonly string[] } | null;
}

export interface BriefInput {
  as_of: string;
  items: readonly BriefItem[];
  /** When the asks held until review time start to count (the review_time setting). */
  review_time: string;
  /** The overview's system actions: an alarm, a pause, a migration. */
  system_actions: readonly { text: string; command: string }[];
  /** The items merged since local midnight, newest first. */
  merged: readonly { work_item_id: string; title: string | null; merged_at: string }[];
  /** The ids of the items whose newest review passed with no build since. */
  passed_review: ReadonlySet<string>;
  main: MainRuns;
  load: { host: HostLoad; memory: MemorySample | null };
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
/** "2 items and 1 alarm": the parts that are not 0. */
const parts = (list: readonly [number, string, string?][]): string => list.filter(([n]) => n > 0).map(([n, one, many]) => count(n, one, many)).join(" and ");
const named = (it: { id: string; title: string | null }) => ({ id: shortItemId(it.id), title: cut(it.title ?? "(no title)", TITLE_MAX) });

/** A run's step as the glossary names it (design-system/writing.md). */
const STEPS: Record<string, string> = {
  triage: "planning", implement: "building", review: "review", resolve: "fixing a merge conflict", update: "bringing the change up to date",
  "merge-check": "the checks before the merge", screenshot: "taking screenshots",
};
const stepOf = (it: BriefItem): string => {
  const kind = String(it.run?.kind ?? "checks");
  return STEPS[kind] ?? kind.replaceAll(/[-_]/g, " ");
};

/** A why sentence in the owner's words: they are the person, a change is merged (not a PR), no command to type. */
const ownerWords = (text: string): string =>
  text.replace(/\bmerge the PR\b/g, "merge it").replace(/: \/retry$/, "").replace(/\s?\(\/retry\)/g, "").replace(/\/retry\b/g, "retry it")
    .replace(/\ba person\b/g, "the owner").replace(/\bA person\b/g, "The owner").replace(/another issue/g, "another item").replace(/\b1 open phases\b/g, "1 open phase");

/** The digest. */
export function overviewBrief({ as_of, items, review_time, system_actions, merged, passed_review, main, load }: BriefInput) {
  const now = new Date(as_of);
  const when = (at: string | null): string => whenText(at ?? as_of, now);
  const trimmed: { field: string; shown: number; total: number }[] = [];
  const list = <T, R>(rows: readonly T[], field: keyof typeof BRIEF_ROWS, path: string, row: (r: T) => R) => {
    if (rows.length > BRIEF_ROWS[field]) trimmed.push({ field: `${path}.items`, shown: BRIEF_ROWS[field], total: rows.length });
    return { total: rows.length, items: rows.slice(0, BRIEF_ROWS[field]).map(row) };
  };
  const titles = new Map(items.map((it) => [shortItemId(it.id), it.title]));
  /** Every full id in a text as the item's title and short id. */
  const naming = (text: string): string =>
    text.replace(/\bwi_[0-9a-f]{8,}\b/g, (id) => {
      const short = shortItemId(id), title = titles.get(short);
      return title ? `"${cut(title, TITLE_MAX)}" (${short})` : short;
    });
  /** Why the item waits, with the agent's question or the merge check's finding when its row has one. */
  const whyOf = (it: BriefItem): string => {
    const words = ownerWords(reasonWords(String(it.why.reason_code), (it.why.params ?? {}) as Record<string, string | number>));
    const adds = it.item_phase === "needs_approval" || it.item_phase === "ready_to_merge" ? null : it.need?.reason;
    return cut(naming(typeof adds === "string" ? `${words} (${adds})` : words), WHY_MAX);
  };
  const ask = (it: BriefItem) => ({
    ...named(it), owner_does: STATES[it.item_phase as keyof typeof STATES].action, why: whyOf(it), waiting_since: when(it.since), can_merge: it.merge?.enabled === true,
  });

  const needs = items.filter((it) => groupOf(it.item_phase) === "needs");
  const due = needs.filter((it) => it.held !== true);
  const held = needs.filter((it) => it.held === true);
  const total = due.length + system_actions.length;
  const later = held.length === 0 ? "" : ` ${count(held.length, "more item waits", "more items wait")} until ${review_time} and ${held.length === 1 ? "is" : "are"} not in that count.`;

  const ready = needs.filter((it) => it.item_phase === "ready_to_merge");
  const passed = items.filter((it) => passed_review.has(it.id) || it.item_phase === "ready_to_merge");
  const blocked = passed.length - ready.length;
  // A run in progress counts whatever the item's state says: one that clashes with another item's run shows as blocked by it.
  const running = items.filter((it) => it.run?.status === "running" || it.item_phase === "running");
  const rest = items.filter((it) => !running.includes(it) && !needs.includes(it));
  const queued = rest.filter((it) => it.item_phase === "queued").sort((a, b) => Number(a.run?.position ?? Infinity) - Number(b.run?.position ?? Infinity));
  const held_back = rest.filter((it) => it.item_phase === "held" || it.item_phase === "blocked_by_task");
  // A later phase waits only for the phase before it: its parent, in the same list, stands for it.
  const waiting = held_back.filter((it) => !String(it.why.reason_code).startsWith("phase_prev"));
  const phases = held_back.length - waiting.length;
  const problems = rest.filter((it) => !queued.includes(it) && !held_back.includes(it));

  return {
    as_of: when(as_of),
    needs_you: {
      says: `${total === 0 ? "Nothing needs the owner now." : `${total === 1 ? "1 thing needs" : `${total} things need`} the owner now: ${parts([[due.length, "item"], [system_actions.length, "alarm or notice", "alarms and notices"]])}.`}${later}`,
      tasks_page_count: total,
      now: list(due, "now", "needs_you.now", ask),
      later: { from: held.length === 0 ? null : review_time, ...list(held, "later", "needs_you.later", ask) },
      alarms: list(system_actions, "alarms", "needs_you.alarms", (a) => ({ text: naming(a.text), do: naming(a.command) })),
    },
    merging: {
      says: passed.length === 0 ? "No item has passed review and waits to merge."
        : `${count(passed.length, "item")} passed review: ${ready.length} ready to merge, ${blocked} not mergeable yet (see each one's state).`,
      passed_review: list(passed, "passed_review", "merging.passed_review", (it) => ({
        ...named(it), state: it.item_phase === "ready_to_merge" ? `Ready to merge${it.merge?.enabled === true ? "" : ` (Merge is off now: ${typeof it.merge?.reason === "string" ? it.merge.reason : "not checked yet"})`}: waits for the owner to merge it`
          : it.run === null ? whyOf(it) : `${it.item_phase === "running" ? "Now" : "Next, waiting its turn"}: ${stepOf(it)}`,
      })),
    },
    main: mainState(main, merged, now),
    load: { says: loadWords(load.host, load.memory), programs: load.host.top },
    running: list(running, "running", "running", (it) => ({ ...named(it), doing: stepOf(it), since: when(String(it.run?.started_at ?? it.since ?? as_of)) })),
    open: {
      total: items.length,
      says: `${count(items.length, "open item")}: ${needs.length} on the owner, ${running.length} running, ${queued.length} queued, ${held_back.length} waiting for another item or phase, ${problems.length} stopped by a problem.`,
    },
    problems: list(problems, "problems", "problems", (it) => ({ ...named(it), why: whyOf(it) })),
    next: {
      says: `${count(queued.length, "item is", "items are")} queued, next first. ${count(waiting.length, "item waits", "items wait")} for another item to finish`
        + `${phases === 0 ? "" : `, and ${count(phases, "later phase waits", "later phases wait")} for an earlier phase`}. Each title says what changes when it is merged.`,
      queued: list(queued, "next", "next.queued", (it) => ({ ...named(it), next_step: stepOf(it) })),
      waiting: list(waiting, "waiting", "next.waiting", (it) => ({ ...named(it), waits: whyOf(it) })),
    },
    merged_today: list(merged, "merged_today", "merged_today", (m) => ({ ...named({ id: m.work_item_id, title: m.title }), merged_at: when(m.merged_at) })),
    trimmed,
  };
}

/** Whether main passes its full test run: the newest result wins, and what merged after it is named as not covered. */
function mainState({ green, red }: MainRuns, merged: BriefInput["merged"], now: Date) {
  const failed = red !== null && (green === null || red.at > green.at) ? red : null;
  const last = failed ?? green;
  if (last === null) return { state: "unknown", says: "No full test run on main is stored yet.", commit: null, failing_tests: [] as string[] };
  const commit = last.sha.slice(0, 12), at = whenText(last.at, now);
  const since = merged.filter((m) => m.merged_at > last.at).length;
  const after = since === 0 ? "" : ` ${count(since, "change")} merged today after that run; the next full run tests ${since === 1 ? "it" : "them"}.`;
  if (failed === null) return { state: "green", says: `Main is green: its last full test run passed ${at} on commit ${commit}.${after}`, commit, failing_tests: [] as string[] };
  const tests = failed.failing_tests.slice(0, TESTS_MAX).map((t) => cut(t, WHY_MAX));
  const names = tests.length === 0 ? " The run kept no failing test's name." : ` ${failed.failing_tests.length >= TESTS_KEPT ? "At least " : ""}${count(failed.failing_tests.length, "test")} failed.`;
  return failed.open
    ? { state: "red", says: `Main is red: its last full test run failed ${at} on commit ${commit}.${names}${after}`, commit, failing_tests: tests }
    : { state: "unknown", says: `Main's last full test run failed ${at} on commit ${commit}; its alarm was closed since, and no full run has passed after it.${names}${after}`, commit, failing_tests: tests };
}
