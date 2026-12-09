// runs.results (RFC 0015 §5.5): how a run ended. RunCompleted{run_id, attempt, kind, work_item_id, status} and
// RunFailed{run_id, attempt, kind, work_item_id, status}. The subject is the work item, so the default partition key
// gives one partition per item and an item's results keep their order.

import { defineTopic } from "../../shared/topic.js";

export const RUN_COMPLETED = "RunCompleted";
export const RUN_FAILED = "RunFailed";

export default defineTopic({
  name: "runs.results",
  owner: "worker",
  messages: { [RUN_COMPLETED]: "event", [RUN_FAILED]: "event" },
  consumption: "partitioned",
  retentionDays: 7,
});
