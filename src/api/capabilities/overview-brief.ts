// overview.brief (design 04-chat-agent): one short digest of the factory, the first read of the chat's status
// questions. It reads what the dashboard draws, the Tasks page's item rows (listItems with no filter) and the
// overview's system actions, and today's merges as the merge records give them; src/core/overview-brief.ts builds the answer.
import type { BriefInput } from "../../core/overview-brief.js";
import type { Timestamp } from "../../shared/types.js";
import { type Declared, declare } from "../registry.js";
import { array, integer, jsonObject, object, string } from "../schema.js";


const OUTPUT = object({
  as_of: string(),
  counts: object({ open: integer(), by_stage: jsonObject(), by_blocked_on: jsonObject() }),
  needs_you: object({
    total: integer(), held: integer(),
    items: array(object({ id: string(), title: string(), why: string(), waiting_since: string(), commands: array(string()) })),
    checks: array(object({ text: string(), command: string() })),
  }),
  running: object({ total: integer(), items: array(object({ id: string(), title: string(), doing: string(), since: string() })) }),
  merged_today: object({ total: integer(), items: array(object({ id: string(), title: string(), merged_at: string() })) }),
  trimmed: array(object({ field: string(), shown: integer(), total: integer() })),
});

export const OVERVIEW_BRIEF: readonly Declared[] = [
  declare({
    id: "overview.brief", area: "overview", permission: "read", method: "GET", path: "/api/v1/overview/brief",
    description: "A short digest for status questions: the open items counted by stage and by what blocks them, what needs the owner as the Tasks page's Needs you shows it "
      + "(total is that page's count; held, the asks left out of it until review time; each item with its why, since when it waits and its commands), the running items and the items merged since local midnight. "
      + "Each list has its total; trimmed names a list cut to fewer rows.",
    input: object({}), output: OUTPUT,
    run: async (c) => {
      const [{ api, listItems }, { overviewBrief }] = await Promise.all([import("../../ui/api.js"), import("../../core/overview-brief.js")]);
      const { as_of, items } = (await listItems(c.d, new URLSearchParams())).value as Pick<BriefInput, "as_of" | "items">;
      const { system_actions } = (await api(c.d, new URL("http://localhost/api/v1/overview"))).value as Pick<BriefInput, "system_actions">;
      const midnight = new Date(c.d.clock.now());
      midnight.setHours(0, 0, 0, 0);
      const merges = await c.d.store.listMergeEvaluations(midnight.toISOString() as Timestamp); // oldest first
      return overviewBrief({ as_of, items, system_actions, merged: merges.reverse() });
    },
  }),
];
