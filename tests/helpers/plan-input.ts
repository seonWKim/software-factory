import type { Ctx } from "../../src/controller/units/context.js";
import type { ControllerReader } from "../../src/controller/units/kernel.js";
import { RunSchedulerUnit } from "../../src/controller/units/run-scheduler/run-scheduler.unit.js";
import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import type { FactoryConfig } from "../../src/shared/config-types.js";

type PlanInput = Parameters<FactoryStore["planRunRequests"]>[0];

/**
 * The plan input one run scheduler step reads, with `coordination` set from the config or left out: the bus claim
 * checks no cost hold, so the coordination settings reach the run scheduler's plan (planRunRequests).
 */
export async function planInputOf(cfg: FactoryConfig): Promise<PlanInput> {
  let seen: PlanInput | undefined;
  const unit = new RunSchedulerUnit({ k: { live: { config: () => cfg, workers: () => 4 } } } as unknown as Ctx);
  const reader = {
    planRunRequests: async (input: PlanInput) => {
      seen = input;
      return { request: [], withdraw: [] };
    },
  };
  await unit.load(reader as unknown as ControllerReader);
  return seen!;
}
