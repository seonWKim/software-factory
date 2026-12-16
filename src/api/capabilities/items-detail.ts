// The item page's capabilities beyond the list and the commands (design 09-dashboard-item): one item, the dependency graph,
// the Changes tab, a run's transcript, a screenshot, Re-check and Attach. api.ts answers the item, the graph and the
// transcript (src/api/legacy.ts viaApi); the rest call the handler their hand-wired route calls, through a dynamic import.
// A `:name` segment is a required input field. An attachment's largest body is the server's own (MAX_ATTACH_BODY), checked
// before the guards.
import { latestSpec } from "../../shared/commands.js";
import type { BriefInput } from "../../core/overview-brief.js";
import type { PlanTexts } from "../../core/queue-outlook.js";
import { type Declared, declare, refuse } from "../registry.js";
import { type Answer, hasCommands, viaApi, wiredGet, wiredPost } from "../legacy.js";
import { array, boolean, bytes, integer, jsonObject, nullable, number, object, optional, string } from "../schema.js";

const OUT = jsonObject();

const PLAN = object({
  id: string(), title: nullable(string()), problem: nullable(string()), done_criteria: array(string()),
  decisions: array(object({ question: string(), default: nullable(string()) })), waiting: boolean(), allowed_paths: array(string()), updated_at: string(),
});
const MERGED = object({
  says: string(), hours: number(), since: string(), total: integer(),
  items: array(object({ id: string(), title: nullable(string()), merge_sha: string(), closed_at: string(), merged: string() })),
});
const PLANS = object({
  as_of: string(), says: string(), total: integer(), changes_total: integer(),
  groups: array(object({ group: string(), total: integer(), changes: array(object({ n: integer(), id: string(), changes: string() })) })), cut: nullable(string()),
  waiting: object({ says: string(), owner: object({ total: integer(), items: array(object({ id: string(), title: string(), owner_does: string() })) }) }),
});
/** The most open items whose plans items.plans reads. */
const PLANS_SCAN = 1_000;
/** The default window of items.merged and its longest, in hours. */
const MERGED_HOURS = 2;
const MERGED_HOURS_MAX = 24 * 366;

export const ITEMS_DETAIL: readonly Declared[] = [
  declare({
    id: "items.get", area: "items", permission: "read", method: "GET", path: "/api/v1/items/:id",
    description: "One work item as its page shows it: the item, its timeline, runs, sleeps, transcripts, thread, commands and proposals; 404 for an unknown item.",
    input: object({ id: string() }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/items/:id", i),
  }),
  declare({
    id: "items.plan", area: "items", permission: "read", method: "GET", path: "/api/v1/items/:id/plan",
    description: "One item's plan alone: id, title, the newest stored spec's problem (null: none), the stored done-when lines (done_criteria), the spec's decisions for the owner (each question with its default, null when it has none), "
      + "waiting (true when the item waits for the owner, as items.get's why.next_actor says), allowed_paths and updated_at; 404 for an unknown item.",
    input: object({ id: string() }), output: PLAN,
    run: async (c, i) => {
      const w = await c.d.store.getWorkItem(i.id as never);
      if (w === null) return refuse(404, "Not found.");
      const spec = latestSpec(await c.d.store.listRuns(w.id), await c.d.store.listStateChanges(w.id));
      // waiting is items.get's own why.next_actor; a detail that cannot be read leaves it false, the plan still answers.
      const detail = await viaApi(c, "/api/v1/items/:id", i).catch(() => null);
      const waiting = detail !== null && !("status" in detail) && (detail.item as { why?: { next_actor?: unknown } } | undefined)?.why?.next_actor === "human";
      return {
        id: w.id, title: w.title, problem: spec?.problem ?? null, done_criteria: w.done_criteria ?? [],
        decisions: (spec?.decision_items ?? []).map((x) => ({ question: x.text, default: x.default ?? null })),
        waiting, allowed_paths: w.allowed_paths, updated_at: String(w.updated_at),
      };
    },
  }),
  declare({
    id: "items.plans", area: "items", permission: "read", method: "GET", path: "/api/v1/items/plans",
    description: "What the factory will look like once everything queued is merged: each open item's change in one plain sentence from its plan (never its title), in the queue's order (n) and grouped by what it is about; a plan built in phases is one change. "
      + "says counts them, each group's total counts all of its changes, cut says how many are left out (null: none), and waiting says how many items wait for what, with the ones that wait for the owner by name.",
    input: object({}), output: PLANS,
    run: async (c) => {
      const [{ listItems }, { queueOutlook }, { latestSpec }, { Withholder }] = await Promise.all([
        import("../../ui/api.js"), import("../../core/queue-outlook.js"), import("../../shared/commands.js"), import("../../ui/withhold.js"),
      ]);
      const store = c.d.store;
      const [list, stored] = await Promise.all([listItems(c.d, new URLSearchParams()), store.listWorkItemsWhere({ exclude_closed: true, limit: PLANS_SCAN })]);
      const { as_of, items } = list.value as Pick<BriefInput, "as_of" | "items">;
      const runs = await store.listRunsOfItems(stored.filter((w) => w.stage !== "NEW").map((w) => w.id));
      // Scanned whole here, since the outlook cuts them.
      const w = new Withholder(c.d.scanner);
      const plain = async (v: string | null) => (v === null ? null : (await w.plain(v)).text);
      const plans = new Map(await Promise.all(stored.map(async (it): Promise<[string, PlanTexts]> => [
        it.id, { in_short: await plain(latestSpec(runs.filter((r) => r.work_item_id === it.id), await store.listStateChanges(it.id))?.in_short ?? null), request: await plain(it.issue_text ?? it.problem) },
      ])));
      return queueOutlook({ as_of, items, plans });
    },
  }),
  declare({
    id: "items.merged", area: "items", permission: "read", method: "GET", path: "/api/v1/items/merged",
    description: "The items merged in the last `hours` (default 2, a fraction for minutes), by merge time, newest first. says is the answer in one sentence: the total and the window's start (since) in local words; total counts every merge of the window. Each item: id, title, merge_sha, when it merged (closed_at, and merged in local words).",
    input: object({ hours: optional(number()) }), output: MERGED,
    run: async (c, i) => {
      const { mergedSays, mergesSince } = await import("../../core/merges-since.js"), { whenText } = await import("../../shared/plain-words.js");
      const now = c.d.clock.now(), hours = i.hours !== undefined && i.hours > 0 ? Math.min(i.hours, MERGED_HOURS_MAX) : MERGED_HOURS;
      const since = new Date(now.getTime() - hours * 3_600_000);
      const merges = await mergesSince(c.d.store, since);
      return {
        says: mergedSays(merges.length, hours, since, now), hours, since: whenText(since.toISOString(), now), total: merges.length,
        items: merges.map((m) => ({ id: m.work_item_id, title: m.title, merge_sha: m.merge_sha, closed_at: String(m.merged_at), merged: whenText(m.merged_at, now) })),
      };
    },
  }),
  declare({
    id: "items.graph", area: "items", permission: "read", method: "GET", path: "/api/v1/items/graph",
    description: "The items and the runs of a window (1h, 6h, 24h or 7d) as the dependency graph's nodes and edges; 400 for a window it does not take.",
    input: object({ window: optional(string()) }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/items/graph", i),
  }),
  declare({
    id: "items.changes", area: "items", permission: "read", method: "GET", path: "/api/v1/items/:id/changes",
    description: "The Changes tab: each changed file of the item's branch with its counts, and with path that file's diff (cut at its limit, truncated then). 404 for an unknown item or no branch.",
    input: object({ id: string(), path: optional(string()) }), output: OUT,
    run: wiredGet(async (d, i: { id: string; path?: string }) => (await import("../../ui/changes.js")).readItemChanges(d, i.id, i.path ?? null)),
  }),
  declare({
    id: "items.transcript", area: "items", permission: "read", method: "GET", path: "/api/v1/items/:id/runs/:run/transcript",
    description: "A page of one run's stored transcript (part, filter, offset, tail=1 for the end); 404 for an unknown item or run, 400 for a bad filter or offset.",
    input: object({ id: string(), run: string(), part: optional(string()), filter: optional(string()), offset: optional(string()), tail: optional(string()) }), output: OUT,
    scanned: true,
    run: (c, i) => viaApi(c, "/api/v1/items/:id/runs/:run/transcript", i),
  }),
  declare({
    id: "items.screenshot", area: "items", permission: "read", method: "GET", path: "/api/v1/screenshot",
    description: "One image of an item's screenshot run, as a PNG data URL (item, run, page, width, theme). Only a capture the run's outcome lists is read; 404 for anything else.",
    input: object({ item: optional(string()), run: optional(string()), page: optional(string()), width: optional(string()), theme: optional(string()) }), output: OUT,
    run: wiredGet(async (d, i: Record<string, string | undefined>) => (await import("../../ui/item-screenshots.js")).readScreenshot(d, new URLSearchParams(Object.entries(i).filter((e): e is [string, string] => e[1] !== undefined)))),
  }),
  declare({
    id: "items.recheck", area: "items", permission: "owner", method: "POST", path: "/api/v1/items/:id/merge-check/recheck",
    description: "Re-check an item's merge check: deletes its stored one, so the next read makes a new one; cleared says whether there was one. 404 for an unknown item.",
    input: object({ id: string() }), output: OUT,
    run: wiredPost(hasCommands, async (d, i: { id: string }) => (await import("../../ui/changes.js")).recheckMergeCheck(d, i.id)),
  }),
  declare({
    id: "items.attach", area: "items", without_asking: true, permission: "owner", method: "POST", path: "/api/v1/attachments",
    description: "Attach a link (kind link, url, label) or an image (kind image, data as base64, name, size) to an item (id), as `factory attach`. 400 for a bad body, 403, 404 for an unknown item, 409 with the one refusal `factory attach` gives, 503 with no commands actor. "
      + "chat_image_ids (stored chat images, at most 5; kind then left out) copies those images onto the item as new attachments, only while it is New (409 otherwise); the chat keeps its own.",
    input: object({ id: string(), kind: optional(string()), chat_image_ids: optional(array(string())), url: optional(string()), label: optional(string()), data: optional(bytes()), name: optional(string()), size: optional(integer()) }), output: OUT,
    run: wiredPost(hasCommands, async (d, i: Answer) => {
      const { writeAttachment } = await import("../../ui/attachments-api.js"), { attach } = await import("../../shared/attachments.js");
      return writeAttachment(d, i, attach);
    }),
  }),
];
