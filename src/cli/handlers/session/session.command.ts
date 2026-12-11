import { buildSessionParts } from "../../../compose.js";
import { SESSION_USAGE, parseSessionArgs, runSession, sessionAwake, sessionDeps, sessionWho } from "../../../session-cmd.js";
import { type CommandContext, defineCommand } from "../../command.js";
import { cliEnvironment, stopOnSignals } from "../../support.js";

export default defineCommand({
  names: ["interactive", "session"],
  usage: `  interactive start | status | note | finish | abandon | release
               an interactive task: you handle a work item in your own LLM session; a worker's gates at finish (SET_UP.md).
               \`session\` is the same command`,
  async run(args, ctx) {
    const action = parseSessionArgs([...args]);
    if ("error" in action) {
      console.log(`${action.error}\n${SESSION_USAGE}`);
      return 1;
    }
    if (action.cmd === "release") return release(ctx, action.id);
    const loaded = await ctx.load();
    const who = sessionWho(loaded, await cliEnvironment(loaded.root));
    const parts = await buildSessionParts(loaded);
    try {
      const awake = await sessionAwake(loaded, parts.clock);
      return await runSession(sessionDeps(parts, loaded.stateDir, stopOnSignals(), who, awake), action);
    } finally {
      await parts.close();
    }
  },
});

/**
 * `session release`: the session.release capability, called in process over the dashboard's deps (headless first), as
 * POST /api/v1/sessions/release is, as the CLI identity. Imported here: the dashboard modules are legacy to the CLI component.
 */
async function release(ctx: CommandContext, id: string | undefined): Promise<number> {
  const [{ buildUiParts }, { REGISTRY }, { registryWrite }, { Withholder }] = await Promise.all([
    import("../../../compose.js"), import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
  ]);
  const parts = await buildUiParts(await ctx.load(), { identity: await ctx.identity() });
  try {
    const d = parts as unknown as import("../../../ui/server.js").ServerDeps;
    const r = await registryWrite(REGISTRY, d, "/api/v1/sessions/release", id === undefined ? {} : { work_item_id: id }, new Withholder(parts.scanner));
    const v = r.value as { error?: string; lines?: string[] };
    if (r.status !== 200) {
      console.error(v.error ?? `refused (${r.status})`);
      return 1;
    }
    for (const l of v.lines ?? []) console.log(l);
    return 0;
  } finally {
    await parts.close();
  }
}
