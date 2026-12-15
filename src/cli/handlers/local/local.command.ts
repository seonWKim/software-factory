import { CLI_TOP_WORDS, HELP_WORD, cliName, cliUsageLines, parseLocalCliArgs, resolveItem, runLocalCli, storedProjectCaps } from "../../../core/local-cli.js";
import { storeProjectResolver } from "../../../ui/settings-api.js";
import { type CommandContext, defineCommand } from "../../command.js";
import { buildLocalCliDeps } from "./deps.js";
import { lastRefusedLines, refusalHint } from "./refused.js";

/**
 * `factory task …`, `factory approve|retry|revise|reject|resolve <id> [text]` (issue #200), `factory verdict <id> <verdict>`
 * (issue #523), `factory merge <id>` and `factory help [<id>]` (issue #528): the store only, no GitHub call. Item commands are appended to the CLI command log;
 * the controller applies them.
 */
export default defineCommand({
  names: [...CLI_TOP_WORDS, HELP_WORD],
  usage: `${cliUsageLines()}
               local work items, read by the controller from the store whatever plugins.source lists, acting
               as the CLI identity (cli_user, else local:<git user.email>, else local:<OS user>, else
               local:anonymous), authorized by the owner check; no GitHub call`,
  async run(args, ctx) {
    const action = parseLocalCliArgs(ctx.name, [...args]);
    if ("error" in action) {
      console.error(action.error);
      return 1;
    }
    const identity = await ctx.identity();
    // The wrapper's command name (FACTORY_CLI_NAME, else `factory`), read as src/main.ts reads it for the sentence form.
    const cli = cliName(process.env);
    return ctx.withStore(async (store, loaded) => {
      const schedules = action.action === "schedule" ? scheduleCalls(ctx, loaded, identity) : null;
      const deps = await buildLocalCliDeps(store, loaded, identity, cli, action.action === "schedule" && ["draft", "improve"].includes(action.command.verb), { Plugins: ctx.wiring.Plugins, storedProjectCaps, storeProjectResolver });
      let r;
      try {
        r = await runLocalCli(schedules ? { ...deps, scheduleWriter: schedules.writer } : deps, action);
      } finally {
        await schedules?.close();
      }
      // A refused command's answer for the CLI sender (design 04-gate-commands, 2026-11-13), under the item's full ID.
      if (r.code === 0 && ((action.action === "show" && !action.json) || action.action === "command")) {
        const item = await resolveItem(store, action.id);
        const id = "lines" in item ? action.id : item.id;
        r.lines.push(...(action.action === "show" ? lastRefusedLines(await store.listItemMessages(id)) : [refusalHint(id, cli)]));
      }
      for (const line of r.lines) (r.code === 0 ? console.log : console.error)(line);
      return r.code;
    });
  },
});

type ScheduleWriter = import("../../../core/schedule.js").ScheduleWriter;

/**
 * `schedule add|edit|pause|resume|run|delete` go through the schedules capabilities (design 08-schedules-manage), in process
 * as the CLI identity: callWrite over the registry. The UI parts are built on the first write and closed after the command.
 * The owner check of the core ran before the writer is called, so the in-process owner decision allows; the capability
 * still compares the identity with the store's owner.
 */
function scheduleCalls(ctx: CommandContext, loaded: Parameters<CommandContext["wiring"]["buildUiParts"]>[0], identity: Awaited<ReturnType<CommandContext["identity"]>>): { writer: ScheduleWriter; close: () => Promise<void> } {
  let parts: Awaited<ReturnType<CommandContext["wiring"]["buildUiParts"]>> | null = null;
  const writer: ScheduleWriter = async (verb, id, fields) => {
    const [{ REGISTRY }, { callWrite }] = await Promise.all([import("../../../api/index.js"), import("../../../api/registry.js")]);
    parts ??= await ctx.wiring.buildUiParts(loaded, { identity });
    const d = { store: parts.store, scanner: parts.scanner, clock: parts.clock, pauses: { authorize: async () => ({ allow: true as const }) } } as unknown as Parameters<typeof callWrite>[1];
    const { missed, ...rest } = fields;
    const body = { id, ...rest, ...(missed === undefined ? {} : { skip_when_busy: missed === "skip" }) };
    const r = verb === "pause" || verb === "resume" ? await callWrite(REGISTRY, d, "schedules.enable", { id, enabled: verb === "resume" }, identity.user) : await callWrite(REGISTRY, d, `schedules.${verb}`, verb === "add" || verb === "edit" ? body : { id }, identity.user);
    return r.status === 200 ? { ok: true, schedule: (r.value as { schedule: never }).schedule } : { ok: false, problem: (r.value as { error?: string }).error ?? `refused (${r.status})` };
  };
  return { writer, close: async () => void (await parts?.close()) };
}
