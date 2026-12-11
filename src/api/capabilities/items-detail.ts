// The item page's capabilities beyond the list and the commands (design 09-dashboard-item): one item, the dependency graph,
// the Changes tab, a run's transcript, a screenshot, Re-check and Attach. api.ts answers the item, the graph and the
// transcript (src/api/legacy.ts viaApi); the rest call the handler their hand-wired route calls, through a dynamic import.
// A `:name` segment is a required input field. An attachment's largest body is the server's own (MAX_ATTACH_BODY), checked
// before the guards.
import { type Declared, declare } from "../registry.js";
import { type Answer, hasCommands, viaApi, wiredGet, wiredPost } from "../legacy.js";
import { bytes, integer, jsonObject, object, optional, string } from "../schema.js";

const OUT = jsonObject();

export const ITEMS_DETAIL: readonly Declared[] = [
  declare({
    id: "items.get", area: "items", permission: "read", method: "GET", path: "/api/v1/items/:id",
    description: "One work item as its page shows it: the item, its timeline, runs, sleeps, transcripts, thread, commands and proposals; 404 for an unknown item.",
    input: object({ id: string() }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/items/:id", i),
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
    description: "Attach a link (kind link, url, label) or an image (kind image, data as base64, name, size) to an item (id), as `factory attach`. 400 for a bad body, 403, 404 for an unknown item, 409 with the one refusal `factory attach` gives, 503 with no commands actor.",
    input: object({ id: string(), kind: string(), url: optional(string()), label: optional(string()), data: optional(bytes()), name: optional(string()), size: optional(integer()) }), output: OUT,
    run: wiredPost(hasCommands, async (d, i: Answer) => {
      const { writeAttachment } = await import("../../ui/attachments-api.js"), { attach } = await import("../../shared/attachments.js");
      return writeAttachment(d, i, attach);
    }),
  }),
];
