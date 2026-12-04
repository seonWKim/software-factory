// The Activity capability (design 09-dashboard-activity, 09-api-registry): what the Activity page and the chat read.
// The query stays in src/ui/activity-api.ts; the handler is imported inside the run, so scripts/gen-api.mjs, which loads
// this file with Node's type stripping, never loads it. activity.recent and activity.clear (design 08-activity) read
// and clear the owner's activity events through the store; no capability takes events (a source posts them).

import { type Declared, declare } from "../registry.js";
import { array, integer, nullable, number, object, oneOf, optional, string } from "../schema.js";

const LINK = nullable(object({ kind: oneOf(["transcript", "log"] as const), href: nullable(string()), text: string() }));
const ACTION = object({ seq: number(), kind: string(), subject: string(), outcome: string(), reason: string(), at: string(), link: LINK });
/** activity.recent's default and largest `limit`. */
const RECENT_LIMIT = 100;
const RECENT_MAX = 1000;
const EVENT = object({ seq: number(), source: string(), host: string(), url: string(), title: string(), at: string(), recorded_at: string() });
const ACTOR = object({
  actor_id: string(), name: string(), about: string(), state: oneOf(["idle", "running", "attention"] as const), now: string(),
  last_at: nullable(string()), next_run_at: nullable(string()), transcript: LINK, actions: array(ACTION),
});

export const ACTIVITY: readonly Declared[] = [
  declare({
    id: "activity.actors", area: "activity",
    description: "Every autonomous actor with its name, what it does now, its last and next run and its recent actions (outcome, reason, transcript or log link; none older than the retention days), and the open factory alerts (clear one with POST /api/v1/alarms/dismiss).",
    permission: "read", method: "GET", path: "/api/v1/activity", input: object({}),
    output: object({ as_of: string(), retention_days: number(), actors: array(ACTOR), alerts: array(object({ alert_id: string(), text: string(), created_at: string() })) }),
    run: async (c) => (await import("../../ui/activity-api.js")).readActivity(c.d),
  }),
  declare({
    id: "activity.recent", area: "activity",
    description: "The owner's stored activity events (the host, page and title an activity source saw, and when), newest first, at most limit (default 100, at most 1000). Events past activity.retention_days are gone.",
    permission: "read", method: "GET", path: "/api/v1/activity/events", input: object({ limit: optional(integer()) }),
    output: object({ events: array(EVENT) }),
    run: async (c, i) => ({ events: await c.d.store.listActivityEvents(Math.min(Math.max(i.limit ?? RECENT_LIMIT, 1), RECENT_MAX)) }),
  }),
  declare({
    id: "activity.clear", area: "activity",
    description: "Delete every stored activity event; answers how many it deleted. 403 for anyone but the owner.",
    permission: "owner", method: "POST", path: "/api/v1/activity/events/clear", input: object({}),
    output: object({ cleared: number() }),
    run: async (c) => ({ cleared: await c.d.store.clearActivityEvents() }),
  }),
];
