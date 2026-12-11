import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { definePlugin } from "../../plugin-api.js";
import { ContainerSandbox, stderrLogger } from "./container-sandbox.js";

export default definePlugin({
  kind: "sandbox",
  name: "container",
  // Opt-in (owner decision 2a, 2026-12-05): `noop` stays the default. Each run folder's commands run in its own
  // container; the mounts come from the loaded config (design 05-sandbox.md, Container sandbox).
  create: async (c) => {
    // The configured Clock plugin, through the registry: the sandbox context carries no clock.
    const clock = await c.loaded.registry.clock.plugins[c.loaded.plugins.clock]!(c);
    // The runner's homes and Claude config dir (src/impl/claude/claude-shared.ts, claudeDirs).
    const agents = join(c.loaded.stateDir, "agents");
    const me = userInfo();
    return new ContainerSandbox(c.loaded.worktreesDir, {
      caches: c.loaded.config.toolchain?.caches ?? [],
      deny_paths: c.loaded.config.deny_paths,
      secrets_dir: dirname(c.loaded.secretsFile),
      state_dir: c.loaded.stateDir,
      home: homedir(),
      homes_dir: join(agents, "homes"),
      claude_config_dir: join(agents, "claude-config"),
      local: c.loaded.config.local_only === true,
      clock,
      log: stderrLogger(clock, "sandbox"),
      ...(me.uid >= 0 ? { user: `${me.uid}:${me.gid}` } : {}),
    });
  },
});
