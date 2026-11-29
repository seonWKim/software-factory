// The owner's pause, alarm and standing-approval capabilities (design 05-restart-pauses, 09-notifications, 09-dashboard-system):
// the pauses in effect and Resume now, Stop all agents, an alarm's dismissal and the standing rules' read and write. The
// handlers stay in src/ui/pause-api.ts, alarm-api.ts and standing-api.ts; each run calls the one its hand-wired route calls
// (src/api/legacy.ts), through a dynamic import. Each write checks the owner itself (approve_spec, 403).
import { type Declared, declare } from "../registry.js";
import { type Answer, hasPauses, viaApi, wiredPost } from "../legacy.js";
import { boolean, jsonObject, number, object, optional, string } from "../schema.js";

const OUT = jsonObject();

export const PAUSES: readonly Declared[] = [
  declare({
    id: "pauses.list", area: "pauses", permission: "read", method: "GET", path: "/api/v1/pauses",
    description: "Each claim pause in effect with when it ends, the owner pause with when it began, and the page's CSRF token when Resume is wired.",
    input: object({}), output: OUT,
    run: (c) => viaApi(c, "/api/v1/pauses", {}),
  }),
  declare({
    id: "pauses.resume", area: "pauses", permission: "owner", method: "POST", path: "/api/v1/pauses/resume",
    description: "End one pause by its name, as `factory resume <name>`. 400 for a name that is not a pause, 403 for anyone but the owner.",
    input: object({ name: string() }), output: OUT,
    run: wiredPost(hasPauses, async (d, i: Answer) => (await import("../../ui/pause-api.js")).resumePause(d, d.pauses!, i)),
  }),
  declare({
    id: "pauses.stop-agents", area: "pauses", permission: "owner", method: "POST", path: "/api/v1/agents/stop",
    description: "Stop all agents (the top bar's button, as `factory stop`): starts the owner pause, which Resume now ends. Takes no field; 403 for anyone but the owner.",
    input: object({}), output: OUT,
    run: wiredPost(hasPauses, async (d) => (await import("../../ui/pause-api.js")).stopAllAgents(d, d.pauses!)),
  }),
  declare({
    id: "pauses.dismiss-alarm", area: "pauses", permission: "owner", method: "POST", path: "/api/v1/alarms/dismiss",
    description: "Dismiss an alarm by its alert_id, as `factory alarm dismiss`; dismissed is false when it already was. 400 for no id, 403 for anyone but the owner, 404 for an unknown alert.",
    input: object({ alert_id: string() }), output: OUT,
    run: wiredPost(hasPauses, async (d, i: Answer) => (await import("../../ui/alarm-api.js")).dismissPost(d, d.pauses!, i)),
  }),
  declare({
    id: "standing.read", area: "standing", permission: "read", method: "GET", path: "/api/v1/standing",
    description: "The standing approvals: each rule with its gate, tier, threshold and whether it is on, when it last fired and the items it approved in the last 7 days.",
    input: object({}), output: OUT,
    run: (c) => viaApi(c, "/api/v1/standing", {}),
  }),
  declare({
    id: "standing.write", area: "standing", permission: "owner", method: "POST", path: "/api/v1/standing",
    description: "Turn a standing rule (rule) on or off with enabled (and the proposal that asked), edit its threshold with action edit, or remove it with action remove. 400 for a body the action does not take, 403 for anyone but the owner.",
    input: object({ rule: string(), action: optional(string()), enabled: optional(boolean()), threshold: optional(number()), proposal: optional(string()) }), output: OUT,
    run: wiredPost(hasPauses, async (d, i: Answer) => (await import("../../ui/standing-api.js")).writeStanding(d, d.pauses!, i)),
  }),
];
