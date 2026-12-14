// The items capabilities (design 09-api-registry). GET /api/v1/items, the ranked list of work items: its handler
// stays in src/ui/api.ts (listItems), imported inside the run so scripts/gen-api.mjs never loads it. The query's
// fields are strings; parseFilters (src/ui/filters.ts) checks them, so its 400 texts stay ("Unknown state.").
// POST /api/v1/items/:id/commands, one item command: the id is the path's, and the run ends in itemCommandSend
// (src/ui/commands.ts), the chat's chat.command path too, so parseCommand's 400 texts, the 503 with no actor and the
// 404 for no item stay. A 202, since the controller still handles every command but Approve and Merge.

import { type Declared, declare, refuse } from "../registry.js";
import { integer, jsonObject, nullable, number, object, oneOf, optional, string } from "../schema.js";
import { ITEMS_OUTPUT } from "../schemas/items.js";

const filter = () => optional(string());

/** The item command's largest body: a command and a 2000-character note fit well inside it. Here, not in src/ui, which this file may not import. */
const MAX_COMMAND_BODY = 16 * 1024;

export const ITEMS: readonly Declared[] = [
  declare({
    id: "items.list", area: "items",
    description: "The work items, ranked, with the list's facets and counts; filtered by state, stage, tier, run kind, unblocks, closed, words (q), task project and blocked_on (human: the items blocked on the owner). "
      + "For what is stale, stuck or forgotten, unchanged_days: only the items that have not changed for that many days (2 unless the owner names another; 0: every item), the one unchanged longest first. "
      + "total is their full count, so a cut list still holds the oldest; updated_at is when each last changed.",
    permission: "read", method: "GET", path: "/api/v1/items",
    input: object({ state: filter(), stage: filter(), tier: filter(), kind: filter(), unblocks: filter(), closed: filter(), q: filter(), project: filter(), blocked_on: filter(), unchanged_days: optional(number()) }),
    output: ITEMS_OUTPUT,
    run: async (c, i) => {
      const { answerOf, listItems } = await import("../../ui/api.js");
      const params = new URLSearchParams(Object.entries(i).flatMap(([k, v]): [string, string][] => (v === undefined ? [] : [[k, String(v)]])));
      return answerOf(await listItems(c.d, params));
    },
  }),
  declare({
    id: "items.command", area: "items",
    description: "Send one item command from the dashboard: an item command with its note (approve, reject, revise, retry, merge, restart and the others), "
      + "a sentence (its words as note, for the controller's plain-words reader), or a proposal's Confirm all (proposal_confirm) or Cancel (proposal_cancel) with the proposal's id. "
      + "Recorded as one app command request; Approve and Merge also answer their outcome, the item's state and the refusal, if any.",
    permission: "owner", method: "POST", path: "/api/v1/items/:id/commands", max_body: MAX_COMMAND_BODY, status: 202,
    input: object({ id: string(), command: string(), note: optional(string()), proposal: optional(string()) }),
    output: object({
      request_id: string(), seq: integer(), command: string(), work_item_id: string(),
      outcome: optional(oneOf(["applied", "already_done", "refused", "queued"] as const)), state: optional(jsonObject()), refusal: optional(nullable(string())), refusal_code: optional(nullable(string())),
    }),
    run: async (c, i) => {
      const { itemCommandSend, parseCommand } = await import("../../ui/commands.js");
      const { id: raw, ...fields } = i;
      const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      let id: string;
      try {
        id = decodeURIComponent(raw);
      } catch {
        // The body's own error comes first: a bad body is a 400 whatever the path's id.
        const parsed = parseCommand(body);
        return refuse("error" in parsed ? 400 : 404, "error" in parsed ? parsed.error : "No such work item.");
      }
      const r = await itemCommandSend(c.d, id, body);
      const v = r.value as { error?: string; request_id: string; seq: number; command: string; work_item_id: string; outcome?: "applied" | "already_done" | "refused" | "queued"; state?: Record<string, unknown>; refusal?: string | null; refusal_code?: string | null };
      return r.status === 202 ? v : refuse(r.status, v.error ?? "The command was not sent.");
    },
  }),
];
