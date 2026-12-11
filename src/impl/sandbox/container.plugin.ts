import { homedir, userInfo } from "node:os";
import { dirname } from "node:path";
import { definePlugin } from "../../plugin-api.js";
import { claudeDirs } from "../claude/claude-shared.js";
import { ConsoleLogger } from "../log/console-logger.js";
import { ContainerSandbox } from "./container-sandbox.js";

export default definePlugin({
  kind: "sandbox",
  name: "container",
  // Opt-in (owner decision 2a, 2026-12-05): `noop` stays the default. Each run folder's commands run in its own
  // container; the mounts come from the loaded config (design 05-sandbox.md, Container sandbox).
  create: async (c) => {
    // The configured Clock plugin, through the registry: the sandbox context carries no clock.
    const clock = await c.loaded.registry.clock.plugins[c.loaded.plugins.clock]!(c);
    const { homesDir, claudeConfigDir } = claudeDirs(c);
    const me = userInfo();
    return new ContainerSandbox(c.loaded.worktreesDir, {
      caches: c.loaded.config.toolchain?.caches ?? [],
      deny_paths: c.loaded.config.deny_paths,
      secrets_dir: dirname(c.loaded.secretsFile),
      state_dir: c.loaded.stateDir,
      home: homedir(),
      homes_dir: homesDir,
      claude_config_dir: claudeConfigDir,
      local: c.loaded.config.local_only === true,
      clock,
      log: new ConsoleLogger(clock, "sandbox"),
      ...(me.uid >= 0 ? { user: `${me.uid}:${me.gid}` } : {}),
    });
  },
});
