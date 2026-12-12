// The golden gate's replay step (design 06-measurement, eval on change). Each poll it reads the local items waiting for
// a merge and, for each whose changed prompt, role or gate files have no stored verdict at their content yet, starts
// the replay (ControllerDeps.golden's `start`: a claim in the store so one replica runs it, then checkChange, which
// stores each verdict and blocks a regression on `eval_regression`). The replay is not awaited: its model calls never
// hold up the controller's other steps. The local merge only reads the stored verdicts. With no `golden` block in
// factory.config.json compose builds no gate, and the step returns before any read. Nothing is kept in process memory.

import { awaitingMerge } from "../support.js";
import { type Ctx, controllerUnit } from "../context.js";
import "../../golden-gate/merge-gate.js"; // ControllerDeps.golden

/** The items read per poll: the merge check's batch (core/merge-check MERGE_CHECK_BATCH, not imported: units import no legacy core). */
const BATCH = 50;

/** The golden gate's replay step: starts the due replays of the items waiting for a local merge. */
export class GoldenGateUnit {
  constructor(private readonly c: Ctx) {}

  /** Starts each due replay, not awaited; returns them so a caller (a test) can wait on them. */
  async replayStep(): Promise<Promise<void>[]> {
    const gate = this.c.k.d.golden;
    if (!gate) return [];
    const waiting = await this.c.k.reader.listWorkItemsWhere({ stage: "REVIEW", blocked_on: "human", limit: BATCH });
    // The items the local merge takes: a factory branch with no PR.
    const local = waiting.filter((it) => awaitingMerge(it) && it.change_ref === null && it.head_branch === null);
    const started: Promise<void>[] = [];
    for (const it of local) {
      const branch = this.c.unit("local-merge").branchOf(it);
      if ((await gate.status(it, branch)).state !== "pending") continue;
      started.push(gate.start(it, branch, (i, key, body) => this.c.unit("outbox").comment(i, key, body)));
    }
    return started;
  }
}

declare module "../../router/unit.js" {
  interface UnitOperations {
    "golden-gate": GoldenGateUnit;
  }
}

export default controllerUnit({
  name: "golden-gate",
  create: (c: Ctx) => new GoldenGateUnit(c),
  steps: [
    { name: "golden replay", every: "poll", order: 55, run: async (u) => void (await u.replayStep()) },
  ],
});
