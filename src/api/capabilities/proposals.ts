// The improvement proposals' capabilities (design 06-improve, 09-dashboard-system): the list, a verdict on one and Improve
// now. The handlers stay in src/ui/improve-api.ts; each run calls the one its hand-wired route calls (src/api/legacy.ts),
// through a dynamic import.
import { type Declared, declare } from "../registry.js";
import { type Answer, hasPauses, wiredGet, wiredPost } from "../legacy.js";
import { jsonObject, object, string } from "../schema.js";

const OUT = jsonObject();

export const PROPOSALS: readonly Declared[] = [
  declare({
    id: "proposals.list", area: "proposals", permission: "read", method: "GET", path: "/api/v1/proposals",
    description: "The improvement proposals of the configured project, newest first, with their state, and the page's CSRF token.",
    input: object({}), output: OUT,
    run: wiredGet(async (d) => (await import("../../ui/improve-api.js")).readProposals(d)),
  }),
  declare({
    id: "proposals.verdict", area: "proposals", permission: "owner", method: "POST", path: "/api/v1/proposals/verdict",
    description: "Approve or reject an improvement proposal (id, verdict); unchanged is true for one already decided. 400 for a bad body, 403 for anyone but the approver, 404 for no such proposal in this project.",
    input: object({ id: string(), verdict: string() }), output: OUT,
    run: wiredPost(hasPauses, async (d, i: Answer) => (await import("../../ui/improve-api.js")).writeProposalVerdict(d, d.pauses!, i)),
  }),
  declare({
    id: "proposals.improve-run", area: "proposals", permission: "owner", method: "POST", path: "/api/v1/improve/run",
    description: "Run the improve step now, as `factory improve`: it files its proposals from the stored runs. Takes no field; the answer is the handler's own report.",
    input: object({}), output: OUT,
    run: wiredPost((d) => d.pauses !== undefined && d.settings !== undefined, async (d) => { // improveRunWired, which a run cannot call before its import
      const api = await import("../../ui/improve-api.js");
      return api.runImproveNow(d as Parameters<typeof api.runImproveNow>[0]);
    }),
  }),
];
