import { definePlugin } from "../../plugin-api.js";
import { sandboxPoolConfig } from "./pool-config.js";
import { PoolSandbox } from "./pool-sandbox.js";

export default definePlugin({
  kind: "sandbox",
  name: "pool",
  // Warm run folders leased per run and reset to its commit (design 05-sandbox.md, Sandbox pool); `sandbox_pool.size` slots.
  create: (c) => new PoolSandbox(c.loaded.worktreesDir, { size: sandboxPoolConfig(c.loaded.file).size, local: c.loaded.config.local_only === true }),
});
