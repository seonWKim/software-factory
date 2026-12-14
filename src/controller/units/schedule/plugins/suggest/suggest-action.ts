// The suggest action (design 08-suggestions): each fired occurrence first asks whether any activity source is
// enabled; with none it reads nothing, calls no model and writes nothing. Otherwise it reads the stored activity
// events and page steps of the last `suggestions_window_days` days (default 7), each egress-scanned (a flagged one is
// left out), groups the steps by time into flows (more than FLOW_GAP_MS without a step starts a new one), reads the
// earlier suggestions with the owner's answers, and makes one model call (prompts/suggest.md, no tools) through
// the LLM provider compose binds (six kinds: feedback, link, skill, plugin, automate (a schedule) and rule, each with the
// proposed object it needs, stored as JSON text in proposed_action). It writes at most `suggestions_max_per_run` (default 5) of the answer's
// suggestions, in the model's order, leaving out one whose title matches a suggestion dismissed in the last 30 days or
// one still waiting for an answer (so a second run of an occurrence writes no title twice), one with no title, and one
// the egress scanner flags. The run's tokens and cost go on its run row, so the schedule's token cap holds it.

import type { ScheduleActionRoute, SuggestDeps, SuggestEvent, SuggestRow, SuggestStep } from "../ports.js";

export const SUGGEST_PROMPT = "prompts/suggest.md";
/** How long a dismissed suggestion's title keeps a new one with the same title from being written (the owner's value). */
export const DISMISS_WINDOW_DAYS = 30;
/** More than this long without a page step starts a new flow (the owner's value: 5 minutes). */
export const FLOW_GAP_MS = 5 * 60_000;
/** The most stored events, and steps, one run reads (newest first) before the window filter, and the most earlier suggestions. */
export const EVENTS_LIMIT = 1000;
export const STEPS_LIMIT = 1000;
export const EARLIER_LIMIT = 100;
export const DAY_MS = 86_400_000;
const KINDS: readonly SuggestRow["kind"][] = ["feedback", "link", "skill", "plugin", "automate", "rule"];

/** The answer the model must give. */
export const SUGGEST_SCHEMA = {
  type: "object",
  required: ["suggestions"],
  properties: {
    suggestions: {
      type: "array",
      items: {
        type: "object",
        required: ["kind", "title", "body", "evidence", "proposed"],
        properties: {
          kind: { type: "string", enum: [...KINDS] },
          title: { type: "string" }, body: { type: "string" }, evidence: { type: "string" },
          // The proposed object each kind needs (prompts/suggest.md); stored as JSON text in proposed_action.
          proposed: { type: "object" },
        },
      },
    },
  },
} as const;

/** Why a suggestion of the answer was not written. */
type Unwritten = "no_title" | "dismissed" | "duplicate" | "over_cap" | "withheld";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
/** A title as the dismissal check compares it: trimmed, lower case, inner spaces as one. */
export const titleKey = (title: string): string => title.trim().toLowerCase().replace(/\s+/g, " ");

/** The suggestions of the model's answer, each field a trimmed string and the kind one of KINDS (else `feedback`); `proposed_action` is the `proposed` object as JSON text (a plain `proposed_action` string when no object is given). */
export function suggestionsOf(parsed: unknown): { kind: SuggestRow["kind"]; title: string; body: string; evidence: string; proposed_action: string }[] {
  const list = (parsed as { suggestions?: unknown } | null)?.suggestions;
  if (!Array.isArray(list)) return [];
  return list.map((s: Record<string, unknown>) => ({
    kind: KINDS.includes(s?.kind as SuggestRow["kind"]) ? (s.kind as SuggestRow["kind"]) : "feedback",
    title: str(s?.title), body: str(s?.body), evidence: str(s?.evidence),
    proposed_action: s?.proposed !== null && typeof s?.proposed === "object" ? JSON.stringify(s.proposed) : str(s?.proposed_action),
  }));
}

/** `steps` sorted by time (then by order on the page), split into flows where more than FLOW_GAP_MS pass without a step. */
export function flowsOf(steps: readonly SuggestStep[]): SuggestStep[][] {
  const sorted = [...steps].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.order - b.order);
  const flows: SuggestStep[][] = [];
  for (const s of sorted) {
    const flow = flows[flows.length - 1], last = flow?.[flow.length - 1];
    if (flow && last && Date.parse(s.at) - Date.parse(last.at) <= FLOW_GAP_MS) flow.push(s);
    else flows.push([s]);
  }
  return flows;
}

/** The model's user message: the limits, the window's events (oldest first), its flows with their steps numbered in order, and the earlier suggestions with their answers. */
export function suggestMessage(m: { max: number; days: number; events: readonly SuggestEvent[]; flows: readonly SuggestStep[][]; earlier: readonly SuggestRow[] }): string {
  const event = (e: SuggestEvent) => `- [${e.seq}] ${e.at} ${e.host}${e.url ? ` ${e.url}` : ""}${e.title ? ` "${e.title}"` : ""}`;
  const step = (s: SuggestStep, i: number) => `  ${i + 1}. ${s.at} ${s.action} ${s.role}${s.name ? ` "${s.name}"` : ""} on ${s.url}`;
  const flows = m.flows.flatMap((f, i) => [`Flow ${i + 1} (${f.length} steps, ${f[0]!.at} to ${f[f.length - 1]!.at}):`, ...f.map(step)]);
  const earlier = (s: SuggestRow) => `- "${s.title}" (${s.kind}, ${s.created_at}): ${s.state}${s.answer_reason ? `, reason: ${s.answer_reason}` : ""}`;
  const none = (lines: readonly string[]) => (lines.length === 0 ? ["(none)"] : lines);
  return [
    `Write at most ${m.max} suggestions.`, "",
    `The owner's activity events of the last ${m.days} days, oldest first (event id in brackets):`, "<events>", ...none([...m.events].reverse().map(event)), "</events>", "",
    `The owner's page steps of the last ${m.days} days, grouped into flows (more than ${FLOW_GAP_MS / 60_000} minutes without a step starts a new flow), oldest first, each flow's steps numbered in order:`,
    "<flows>", ...none(flows), "</flows>", "",
    "Earlier suggestions, newest first, with the owner's answer (new: not answered yet):", "<earlier>", ...(m.earlier.length === 0 ? ["(none)"] : m.earlier.map(earlier)), "</earlier>",
  ].join("\n");
}

/** The suggest route over `deps`. */
export const suggestAction = (deps: SuggestDeps): ScheduleActionRoute => async (_schedule, occurrence_at, ports) => {
  const done = (output: string, tokens = 0, cost_usd: number | null = null) => ports.record({ output, tokens, cost_usd });
  if (!(await deps.enabled())) return done("no activity source is enabled: no model called, nothing written");
  const { suggestions_max_per_run: max, suggestions_window_days: days } = deps.settings();
  const now = new Date(occurrence_at).getTime(), since = now - days * DAY_MS;
  const within = (at: string) => { const t = Date.parse(at); return t >= since && t <= now; };
  const events: SuggestEvent[] = [];
  for (const e of (await deps.events(EVENTS_LIMIT)).filter((e) => within(e.at))) if ((await deps.scan(`${e.host} ${e.url} ${e.title}`)).length === 0) events.push(e);
  const steps: SuggestStep[] = [];
  for (const s of (await deps.steps(STEPS_LIMIT)).filter((s) => within(s.at))) if ((await deps.scan(`${s.url} ${s.action} ${s.role} ${s.name}`)).length === 0) steps.push(s);
  if (events.length === 0 && steps.length === 0) return done(`no activity events or page steps in the last ${days} days: no model called, nothing written`);
  const earlier = await deps.suggestions(EARLIER_LIMIT);
  const system = await deps.prompt();
  if (system === null) throw new Error(`${SUGGEST_PROMPT} cannot be read: no model called, nothing written`);
  if (deps.model === null) throw new Error("no model is set up: nothing written");
  const answer = await deps.model({ system, message: suggestMessage({ max, days, events, flows: flowsOf(steps), earlier }), output_schema: SUGGEST_SCHEMA });
  if (!answer.ok) {
    await done(`suggest run failed${answer.error ? `: ${answer.error}` : ""}`, answer.tokens, answer.cost_usd);
    throw new Error(`suggest run failed${answer.error ? `: ${answer.error}` : ""}`);
  }
  const dismissed = new Set(earlier.filter((s) => s.state === "dismissed" && s.answered_at !== null && Date.parse(s.answered_at) >= now - DISMISS_WINDOW_DAYS * DAY_MS).map((s) => titleKey(s.title)));
  const taken = new Set(earlier.filter((s) => s.state === "new").map((s) => titleKey(s.title)));
  const written: { id: string; title: string }[] = [];
  const unwritten: { title: string; reason: Unwritten }[] = [];
  for (const s of suggestionsOf(answer.parsed)) {
    const key = titleKey(s.title);
    const reason: Unwritten | null = s.title === "" ? "no_title" : dismissed.has(key) ? "dismissed" : taken.has(key) ? "duplicate" : written.length >= max ? "over_cap"
      : (await deps.scan([s.title, s.body, s.evidence, s.proposed_action].join("\n"))).length > 0 ? "withheld" : null;
    if (reason !== null) { unwritten.push({ title: s.title, reason }); continue; }
    written.push({ id: (await deps.insert(s)).id, title: s.title });
    taken.add(key);
  }
  await done(JSON.stringify({ events: events.length, steps: steps.length, written, unwritten }), answer.tokens, answer.cost_usd);
};
