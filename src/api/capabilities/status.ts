// The Status, Work, Workers and Spend pages' read capabilities (design 09-dashboard-system): the overview, the runs of a
// window, the queue, the workers, the spend, the failures, the health report, the unreviewed merges, the session and the
// owner's notices; and Health's one write, health.run (Run checks, design 09-health). api.ts answers all of them but the notices, so a run calls api.ts's own answer for its path
// (src/api/legacy.ts viaApi) with the input as the query; the registry's read entry comes before api.ts, so a request is
// answered here, with the handler's status and text. Each answer is a JSON object whose strings leave through the Withholder.
import { type Declared, declare } from "../registry.js";
import { viaApi, wiredGet } from "../legacy.js";
import { jsonObject, object, optional, string } from "../schema.js";

const OUT = jsonObject();
const none = object({});

export const STATUS: readonly Declared[] = [
  declare({
    id: "overview.read", area: "overview", permission: "read", method: "GET", path: "/api/v1/overview",
    description: "The Status page: the factory's state, its workers, the items by stage, the pauses, the alarms and the system actions; rev is the revision the page was built from, so it can tell it is out of date.",
    input: object({ rev: optional(string()) }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/overview", i),
  }),
  declare({
    id: "runs.list", area: "runs", permission: "read", method: "GET", path: "/api/v1/runs",
    description: "The runs of a window (24h or 7d; the default is the handler's), each with who holds it and until when, never its fencing token; 400 for a window it does not take.",
    input: object({ window: optional(string()) }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/runs", i),
  }),
  declare({
    id: "queue.list", area: "queue", permission: "read", method: "GET", path: "/api/v1/queue",
    description: "The queued runs in claim order, each with why its item waits.",
    input: none, output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/queue", i),
  }),
  declare({
    id: "workers.list", area: "workers", permission: "read", method: "GET", path: "/api/v1/workers",
    description: "Each lease owner of a running run with how many runs it holds, and each live worker process with its slots and runs; a failed process read answers an empty list and its error.",
    input: none, output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/workers", i),
  }),
  declare({
    id: "spend.read", area: "spend", permission: "read", method: "GET", path: "/api/v1/spend",
    description: "The spend by day over a range (from and to, as days; the default is the last days up to today) with the daily and weekly budgets; 400 for a bad day.",
    input: object({ from: optional(string()), to: optional(string()) }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/spend", i),
  }),
  declare({
    id: "failures.list", area: "failures", permission: "read", method: "GET", path: "/api/v1/failures",
    description: "The failed runs of a window (24h or 7d, 24h by default) grouped by error code; 400 for a window it does not take.",
    input: object({ window: optional(string()) }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/failures", i),
  }),
  declare({
    id: "health.read", area: "health", permission: "read", method: "GET", path: "/api/v1/health",
    description: "The last health run's report (doctor's checks, egress-scanned) with the host sleeps; a read never runs the checks (health.run does): before any run, pending is true, checked_at null and checks empty. A failed sleeps read answers an empty list.",
    input: none, output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/health", i),
  }),
  declare({
    id: "health.run", area: "health", permission: "owner", method: "POST", path: "/api/v1/health/run",
    description: "Run the health checks now, as `factory doctor` without --llm (GitHub reads included), and answer the new report as health.read does. Takes no field; a request during a run waits for that run.",
    input: none, output: OUT,
    run: async (c) => {
      await c.d.health.runNow(c.d.scanner);
      return viaApi(c, "/api/v1/health", {});
    },
  }),
  declare({
    id: "unreviewed-merges.list", area: "unreviewed-merges", permission: "read", method: "GET", path: "/api/v1/unreviewed-merges",
    description: "The merges nobody reviewed, newest first, with their change links; limit is a whole number from 1 to 200 (400 otherwise).",
    input: object({ limit: optional(string()) }), output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/unreviewed-merges", i),
  }),
  declare({
    id: "session.read", area: "session", permission: "read", method: "GET", path: "/api/v1/session",
    description: "Who acts from this page and what that user may do (the item commands the actor may send); 404 on a server with no commands.",
    input: none, output: OUT,
    run: (c, i) => viaApi(c, "/api/v1/session", i),
  }),
  declare({
    id: "notices.list", area: "notices", permission: "read", method: "GET", path: "/api/v1/notices",
    description: "The owner notices still pending, newest first.",
    input: none, output: OUT,
    run: wiredGet(async (d) => (await import("../../ui/notices-api.js")).readNotices(d)),
  }),
];
