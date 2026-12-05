import { type Loaded, build } from "../../../compose.js";
import { ConsoleLogger } from "../../../impl/log/console-logger.js";
import { processChannel, runDev, runDevChild, runRoles } from "../../../supervisor.js"; import { type RoleStates, SUPERVISED_ENV } from "../../../shared/updater.js";
import { defineCommand } from "../../command.js";

/**
 * The in-place run (the `none` updater): the controller, worker and outbound loops in this process until `signal`
 * aborts, outbound restarted on a crash (runRoles); `roles` hears outbound's state.
 */
async function runLoops(loaded: Loaded, signal: AbortSignal, roles: (roles: RoleStates) => void): Promise<void> {
  const app = await build(loaded, { signal });
  await runRoles(app, signal, { log: new ConsoleLogger(app.clock, "outbound"), report: roles });
  await app.close();
}

export default defineCommand({
  names: ["dev"],
  usage: `  dev          controller + worker in one process (Phase 1 default); under the git-worktree updater
               it runs them from a built copy of origin/<base_branch> (with no GitHub plugin: the local
               <base_branch>) and restarts on new commits`,
  async run(_args, ctx) {
    const loaded = await ctx.load();
    if (process.env[SUPERVISED_ENV] === "1" && process.send) {
      // Child of the supervisor: a drain (IPC) stops the controller and claiming, then outbound flushes; SIGTERM stays
      // the hard stop. Outbound's state goes back over IPC for the status file.
      const channel = processChannel();
      const stop = new AbortController();
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop.abort());
      process.once("disconnect", () => stop.abort()); // the supervisor is gone: never run as an orphan
      const app = await build(loaded, { signal: stop.signal });
      await runDevChild(app, channel, stop.signal, new ConsoleLogger(app.clock, "controller"));
      await app.close();
      return 0;
    }
    return runDev(loaded, (signal, roles) => runLoops(loaded, signal, roles));
  },
});
