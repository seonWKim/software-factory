import { definePlugin } from "../../plugin-api.js";
import { sandboxPoolConfig } from "./pool-config.js";
import { PoolSandbox } from "./pool-sandbox.js";
import { MERGE_QUEUE_LANE } from "../../shared/sandbox.js";

export default definePlugin({
  kind: "sandbox",
  name: "pool",
  // Warm run folders leased per run and reset to its commit (design 05-sandbox-pool.md); `sandbox_pool.size` general
  // slots, plus one reserved slot per merge check the queue runs at once (`merge_queue.depth`), its lane (Lanes).
  create: (c) => new PoolSandbox(c.loaded.worktreesDir, {
    size: sandboxPoolConfig(c.loaded.file).size,
    lanes: { [MERGE_QUEUE_LANE]: c.loaded.config.merge_queue_depth },
    local: c.loaded.config.local_only === true,
  }),
});
