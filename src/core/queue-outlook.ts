// What the factory will look like once the queue is merged (design 04-chat-agent): the capability items.plans' answer.
// Every open item's change in one plain sentence, taken from its plan (the TO-BE of its In short, else of its request,
// else the request's first sentence, marked Asked for), never from its title, in the queue's order and grouped by what it is about; then
// how many items wait for what. A plan built in phases is one change. Pure: the caller reads and scans the texts whole
// before they are cut here. The answer fits a chat tool result: its sentences get shorter first, then its last changes
// are left out, and `cut` says how many.

import { whenText } from "../shared/plain-words.js";
import { STATES, groupOf } from "../shared/states.js";
import { shortItemId } from "./local-cli.js";
import type { BriefItem } from "./overview-brief.js";
import { CALL_FEATURE_MAX_CHARS } from "./trim-result.js";

/** The longest answer: a tool result less its head (the feature's id, the time it was read). */
export const OUTLOOK_MAX_CHARS = CALL_FEATURE_MAX_CHARS - 500;
/** The widths a change's sentence is tried at, widest first. */
const WIDTHS = [160, 130, 105, 85, 70] as const;
const OWNER_ROWS = 10;
const TITLE_MAX = 60;

/** An item's plan texts: its applied plan's In short, and its request as it came in. */
export interface PlanTexts { in_short: string | null; request: string | null }

/** What a change is about, the first that fits its title, then its sentence. */
const GROUPS: readonly [string, RegExp][] = [
  ["Chat", /\bchat\b|\bask model\b/i],
  ["Connections (calendar, Slack, browser, plugins)", /\bcalendar\b|\bslack\b|\bsync\b|\bbrowser\b|\bplugins?\b|\bchrome\b|\bMCP\b|\bskills?\b|\bdesktop\b/i],
  ["Plans and approvals", /\btriage\b|\bplans?\b|\bspecs?\b|\bapprov\w*|\bneeds[- ]you\b|\bphases?\b/i],
  ["Tests, review and merging", /\btests?\b|\bmerg\w*|\breview\w*|\bconflicts?\b|\bchecks?\b|\bCI\b/i],
  ["Runs, workers and speed", /\bruns?\b|\bworkers?\b|\bsessions?\b|\bslots?\b|\bsandbox\b|\btokens?\b|\bspend\b|\bcosts?\b|\bschedules?\b/i],
  ["Safety", /\bsecrets?\b|\bpassports?\b|\bkeys?\b|\bpermissions?\b|\bguards?\b/i],
  ["Dashboard and look", /\bpages?\b|\bscreens?\b|\bUI\b|\bbuttons?\b|\bdashboard\b|\bdialogs?\b|\bcolou?rs?\b|\bsidebar\b|\btooltips?\b|\bsettings?\b/i],
];
const OTHER = "Everything else";
const groupFor = (title: string, changes: string): string =>
  (GROUPS.find(([, p]) => p.test(title)) ?? GROUPS.find(([, p]) => p.test(changes)))?.[0] ?? OTHER;

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : text);
const plainLine = (text: string): string =>
  text.replace(/\*\*|`/g, "").replace(/^\s*(?:[-*]|\d+\.)\s+/, "").replace(/\bwi_([0-9a-f]{8})[0-9a-f]*\b/g, "$1").replace(/\s+/g, " ").trim();
const sentence = (text: string): string => plainLine(text).split(/(?<=[.!?])\s+(?=[\p{Lu}\p{Lo}"'“])/u)[0]!;

/** The first sentence after `TO-BE:`, or null. */
function toBe(text: string | null): string | null {
  const after = /\bTO-BE:(?:\*\*)?\s*([^\n]+)/i.exec(text ?? "")?.[1];
  return after === undefined || sentence(after) === "" ? null : sentence(after);
}

/** What an item changes, in one sentence; null when neither its plan nor its request says more than its title. */
export function changeOf(title: string, { in_short, request }: PlanTexts): string | null {
  const said = toBe(in_short) ?? (in_short?.trim() ? sentence(in_short.trim().split("\n")[0]!) : null) ?? toBe(request);
  if (said !== null && said !== "") return said;
  const lines = (request ?? "").split("\n").filter((l) => !/^\s*#/.test(l)).map(plainLine);
  const line = lines.find((l) => l !== "" && l !== title && !/^Phase \d+ of \d+\b/i.test(l) && !/^AS-IS\b/i.test(l));
  return line === undefined ? null : `Asked for: ${sentence(line)}`;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The items whose state the queue moves on its own first: merging, running, queued by place, then what waits. */
function rank(it: BriefItem): number {
  const order = ["ready_to_merge", "running", "queued", "needs_approval", "needs_you", "needs_triage", "held", "blocked_by_task"].indexOf(it.item_phase);
  return (order < 0 ? 8 : order) * 10_000 + (it.item_phase === "queued" ? Math.min(Number(it.run?.position ?? 9_999), 9_999) : 0);
}

/** A run in progress is running work, whatever the item's phase (the status answer counts it the same way). */
const isRunning = (it: BriefItem): boolean => it.run?.status === "running" || it.item_phase === "running";

/** The outlook of the open `items` (items.list's rows) with their `plans` by full id. */
export function queueOutlook({ as_of, items, plans }: { as_of: string; items: readonly BriefItem[]; plans: ReadonlyMap<string, PlanTexts> }) {
  const ids = new Set(items.map((it) => it.id));
  const titles = new Map(items.map((it) => [it.id, it.title ?? "(no title)"]));
  const ordered = [...items].sort((a, b) => rank(a) - rank(b));
  // A phase whose whole plan is open too is that plan's change, at the place of its first phase.
  const changes = [...new Set(ordered.map((it) => (it.parent_id != null && ids.has(it.parent_id) ? it.parent_id : it.id)))].map((id, i) => {
    const title = titles.get(id)!, said = changeOf(title, plans.get(id) ?? { in_short: null, request: null });
    return { n: i + 1, id: shortItemId(id), group: groupFor(title, said ?? ""), changes: said ?? `${title} (no plan written yet)` };
  });
  const of = (...phases: string[]) => items.filter((it) => !isRunning(it) && phases.includes(it.item_phase)).length;
  const owner = ordered.filter((it) => !isRunning(it) && groupOf(it.item_phase) === "needs");
  const running = items.filter(isRunning).length, queued = of("queued"), held = of("held"), blocked = of("blocked_by_task");
  const rest = items.length - owner.length - running - queued - held - blocked;
  const answer = (shown: number, width: number) => {
    const rows = changes.slice(0, shown), left = changes.length - shown;
    return {
      as_of: whenText(as_of, new Date(as_of)),
      says: `${count(items.length, "open item makes", "open items make")} ${count(changes.length, "change")} once everything is merged; a plan built in phases is one change.`,
      total: items.length,
      changes_total: changes.length,
      groups: [...new Set(changes.map((c) => c.group))].map((group) => ({
        group, total: changes.filter((c) => c.group === group).length, changes: rows.filter((c) => c.group === group).map((c) => ({ n: c.n, id: c.id, changes: cut(c.changes, width) })),
      })),
      cut: left === 0 ? null : `The last ${count(left, "change")} in the queue ${left === 1 ? "is" : "are"} not listed here; each group's total counts them.`,
      waiting: {
        says: `Of the ${count(items.length, "open item")}: ${running} running, ${queued} queued and ready to go, ${owner.length} waiting for the owner, ${held} held while other work on the same files finishes, `
          + `${blocked} waiting for another item or an earlier phase to merge first${rest === 0 ? "" : `, ${rest} stopped by a problem or not planned yet`}.`,
        owner: { total: owner.length, items: owner.slice(0, OWNER_ROWS).map((it) => ({ id: shortItemId(it.id), title: cut(titles.get(it.id)!, TITLE_MAX), owner_does: STATES[it.item_phase as keyof typeof STATES].action })) },
      },
    };
  };
  const fits = (a: object) => JSON.stringify(a).length <= OUTLOOK_MAX_CHARS;
  for (const width of WIDTHS) {
    const whole = answer(changes.length, width);
    if (fits(whole)) return whole;
  }
  let shown = changes.length - 1;
  while (shown > 0 && !fits(answer(shown, WIDTHS[WIDTHS.length - 1]!))) shown--;
  return answer(shown, WIDTHS[WIDTHS.length - 1]!);
}
