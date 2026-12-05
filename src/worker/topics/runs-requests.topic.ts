// runs.requests (RFC 0015 §5.5): a run the controller asks a worker to execute. RunRequested{run_id, attempt, kind,
// work_item_id, requires}: `requires` is the list of capabilities (`key=value`) a worker must have to claim it. The
// topic is competing: any worker that meets `requires` claims any row, with no order. The subject is the run id.
// RunRequested becomes a command when the worker's consumer lands (wi_bdf902f1); until then it has no handler, and the
// registry requires exactly one handler per command.

import { defineTopic } from "../../shared/topic.js";

export const RUN_REQUESTED = "RunRequested";

export default defineTopic({
  name: "runs.requests",
  owner: "worker",
  messages: { [RUN_REQUESTED]: "event" },
  consumption: "competing",
  retentionDays: 7,
  // A malformed list must not become "no requirements": a worker lacking the requirement would claim the run.
  requires: (m) => {
    const list = m.payload.requires;
    if (!Array.isArray(list) || !list.every((r) => typeof r === "string")) {
      throw new Error(`runs.requests ${m.type} ${m.id}: payload.requires must be a list of strings`);
    }
    return list as string[];
  },
});
