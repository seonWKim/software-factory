// The item page's capabilities beyond the list and the commands (design 09-dashboard-item): one item, the dependency graph,
// the Changes tab, a run's transcript, a screenshot, Re-check and Attach. api.ts answers the item, the graph and the
// transcript (src/api/legacy.ts viaApi); the rest call the handler their hand-wired route calls, through a dynamic import.
// A `:name` segment is a required input field. An attachment's largest body is the server's own (MAX_ATTACH_BODY), checked
// before the guards.
import { type Declared, declare, refuse } from "../registry.js";
import { type Answer, hasCommands, viaApi, wiredGet, wiredPost } from "../legacy.js";
import { array, bytes, integer, jsonObject, nullable, number, object, optional, string } from "../schema.js";

const OUT = jsonObject();

const PLAN = object({ id: string(), title: nullable(string()), done_criteria: array(string()), allowed_paths: array(string()), updated_at: string() });
const MERGED = object({
  says: string(), hours: number(), since: string(), total: integer(),
  items: array(object({ id: string(), title: nullable(string()), merge_sha: string(), closed_at: string(), merged: string() })),
});
const PLANS = object({ as_of: string(), total: number(), listed: number(), projects: jsonObject() });
/** The most open items items.plans reads, and the widest title and summary it answers, in characters. */
const PLANS_SCAN = 200;
const PLAN_TITLE_MAX = 40;
const PLAN_SUMMARY_MAX = 30;
/** Rows within a project: blocked on the owner first, then items nothing blocks, then the rest. */
const planRank = (blockedOn: string | null): number => (blockedOn === "human" ? 0 : blockedOn === null || blockedOn === "none" ? 1 : 2);
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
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
    description: "One item's plan alone: id, title, the stored done-when lines (done_criteria), allowed_paths and updated_at; 404 for an unknown item.",
    input: object({ id: string() }), output: PLAN,
    run: async (c, i) => {
      const w = await c.d.store.getWorkItem(i.id as never);
      if (w === null) return refuse(404, "Not found.");
      return { id: w.id, title: w.title, done_criteria: w.done_criteria ?? [], allowed_paths: w.allowed_paths, updated_at: String(w.updated_at) };
    },
  }),
  declare({
    id: "items.plans", area: "items", permission: "read", method: "GET", path: "/api/v1/items/plans",
    description: "Every open item's plan in one short row, grouped by project under projects: short id, title (40 characters), summary (the first sentence of its problem, 30 characters), blocked_on, and for a phase its parent's short id and phase number. total counts all open items; listed, the rows answered (at most 200). For what the factory will look like once the queue merges.",
    input: object({}), output: PLANS,
    run: async (c) => {
      const { shortItemId } = await import("../../core/local-cli-run.js");
      const [rows, total] = await Promise.all([
        c.d.store.listWorkItemsWhere({ exclude_closed: true, limit: PLANS_SCAN }),
        c.d.store.countWorkItemsWhere({ exclude_closed: true }),
      ]);
      const projects: Record<string, unknown[]> = {};
      for (const w of rows) {
        const first = (w.problem ?? "").trim().split(/(?<=[.!?])\s|\n/)[0] ?? "";
        const phase = w.parent_id !== null && w.phase !== null ? { parent: shortItemId(w.parent_id), phase: w.phase } : {};
        (projects[w.project || "(none)"] ??= []).push({
          id: shortItemId(w.id), title: cut(w.title ?? "(no title)", PLAN_TITLE_MAX), summary: cut(first, PLAN_SUMMARY_MAX), blocked_on: w.blocked_on ?? null, ...phase,
        });
      }
      for (const list of Object.values(projects)) (list as { blocked_on: string | null }[]).sort((a, b) => planRank(a.blocked_on) - planRank(b.blocked_on));
      return { as_of: c.d.clock.now().toISOString(), total, listed: rows.length, projects };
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
    id: "items.attach", area: "items", permission: "owner", method: "POST", path: "/api/v1/attachments",
    description: "Attach a link (kind link, url, label) or an image (kind image, data as base64, name, size) to an item (id), as `factory attach`. 400 for a bad body, 403, 404 for an unknown item, 409 with the one refusal `factory attach` gives, 503 with no commands actor. "
      + "chat_image_ids (stored chat images, at most 5; kind then left out) copies those images onto the item as new attachments, only while it is New (409 otherwise); the chat keeps its own.",
    input: object({ id: string(), kind: optional(string()), chat_image_ids: optional(array(string())), url: optional(string()), label: optional(string()), data: optional(bytes()), name: optional(string()), size: optional(integer()) }), output: OUT,
    run: wiredPost(hasCommands, async (d, i: Answer) => {
      const { writeAttachment } = await import("../../ui/attachments-api.js"), { attach } = await import("../../shared/attachments.js");
      return writeAttachment(d, i, attach);
    }),
  }),
];
