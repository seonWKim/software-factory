import { homedir } from "node:os";
import { dirname } from "node:path";
import { claudeDirs, definePlugin } from "../../plugin-api.js";
import { ConsoleLogger } from "../../shared/log.js";
import { probeAllowlist } from "./container-network.js";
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
    // The `http` network probe's targets (probeTargets), through the registry: no second host list, and none means no network.
    const http = await c.loaded.registry.network_probe.plugins.http?.(c);
    // The process ids, not os.userInfo(): that looks up the passwd entry, which throws where the user has none (CI, sandboxes).
    const uid = process.getuid?.(), gid = process.getgid?.();
    return new ContainerSandbox(c.loaded.worktreesDir, {
      caches: c.loaded.config.toolchain?.caches ?? [],
      deny_paths: c.loaded.config.deny_paths,
      secrets_dir: dirname(c.loaded.secretsFile),
      state_dir: c.loaded.stateDir,
      home: homedir(),
      homes_dir: homesDir,
      claude_config_dir: claudeConfigDir,
      local: c.loaded.config.local_only === true,
      allow: probeAllowlist(http), // design 05-sandbox.md, Container network
      clock,
      log: new ConsoleLogger(clock, "sandbox"),
      ...(uid !== undefined && gid !== undefined && uid >= 0 ? { user: `${uid}:${gid}` } : {}),
    });
  },
});
