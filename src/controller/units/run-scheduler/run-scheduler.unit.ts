// The run scheduler (design 05-dependencies, run scheduler). A pure step: `load` reads the store's plan, made with the
// same start decision claimRun applies (pauses, one branch writer, session, dependency and cost holds, in claim order)
// and the per-factory cap (`workers`), counted over running runs plus requests not yet claimed, where a merge-check may
// take one slot beyond it. `decide` asks the kernel to publish one RunRequested on runs.requests per planned run and
// record its request once per run and attempt, so a repeated tick or a second controller requests nothing twice and a
// requeued attempt is requested again. A request whose run may no longer start is withdrawn, so it frees its slot.
// Workers claim the requests through their bus claim (src/worker/claim.ts, design 10-event-bus), which refuses a
// withdrawn one (runRequestLive); claimRun still takes a run no request names until phase 2.

import type { ControllerReader, ControllerWrite } from "../kernel.js";
import type { ControllerDecision, Ctx } from "../context.js";
import { controllerUnit } from "../context.js";

type Plan = Awaited<ReturnType<ControllerReader["planRunRequests"]>>;

export class RunSchedulerUnit {
  constructor(private readonly c: Ctx) {}

  async load(r: ControllerReader): Promise<Plan> {
    const live = this.c.k.live, coordination = live.config().coordination;
    return r.planRunRequests({ workers: live.workers(), ...(coordination ? { coordination } : {}) });
  }

  decide(p: Plan): ControllerDecision {
    const writes: ControllerWrite[] = p.withdraw.map((request) => ({ kind: "run_request_withdrawn", request }));
    for (const request of p.request) writes.push({ kind: "run_request", request });
    return { writes };
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "run-scheduler": RunSchedulerUnit;
  }
}

export default controllerUnit({
  name: "run-scheduler",
  create: (c: Ctx) => new RunSchedulerUnit(c),
  steps: [
    {
      name: "run scheduler", every: "tick", order: 102,
      load: (u, r) => u.load(r),
      decide: (u, plan: Plan) => u.decide(plan),
    },
  ],
});
