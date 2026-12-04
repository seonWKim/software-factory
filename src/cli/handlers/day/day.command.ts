import { type CommandContext, defineCommand } from "../../command.js";

// `factory day recent|clear` (design 08-activity): the owner's stored activity events, through the declared
// capabilities day.recent and day.clear only, in process, as the Settings page's Activity section calls them
// (headless first, design 09-api-registry). Never the store directly.

const USAGE = `usage: npm run factory -- day recent [--limit N]
usage: npm run factory -- day clear`;

/** day.recent's limit bounds (its declaration's default and largest). */
const LIMIT_DEFAULT = 100;
const LIMIT_MAX = 1000;

interface Listed { events: { host: string; title: string; at: string }[] }
type ApiResult = import("../../../ui/api.js").ApiResult;

/** day recent's limit from its arguments, or null for anything but nothing or `--limit N` with N a whole number 1..1000. */
function limitOf(rest: readonly string[]): number | null {
  if (rest.length === 0) return LIMIT_DEFAULT;
  if (rest.length !== 2 || rest[0] !== "--limit" || !/^[0-9]+$/.test(rest[1]!)) return null;
  const n = Number(rest[1]);
  return n >= 1 && n <= LIMIT_MAX ? n : null;
}

export default defineCommand({
  names: ["day"],
  usage: `  day recent [--limit N]
               the owner's stored activity events, newest first, at most N (1 to 1000, default 100): the time, the host
               and the title, one line each
  day clear    deletes every stored activity event (owner only) and prints how many it deleted`,
  async run(args, ctx) {
    const [sub, ...rest] = args;
    const limit = sub === "recent" ? limitOf(rest) : null;
    if (!(limit !== null || (sub === "clear" && rest.length === 0))) {
      console.error(`${USAGE}\n\n${ctx.usage}`);
      return 1;
    }
    return withCapabilities(ctx, async (call) => {
      if (sub === "clear") {
        const r = await call("day.clear", {});
        if (r.status !== 200) return fail(r);
        console.log(`cleared ${(r.value as { cleared: number }).cleared} activity events`);
        return 0;
      }
      const r = await call("day.recent", { limit });
      if (r.status !== 200) return fail(r);
      const { events } = r.value as Listed;
      for (const e of events) console.log(`${e.at}  ${e.host}  ${e.title}`);
      if (events.length === 0) console.log("no activity events stored");
      return 0;
    });
  },
});

const fail = (r: ApiResult): number => (console.error((r.value as { error?: string }).error ?? `refused (${r.status})`), 1);

/** Runs `fn` with a call of day.recent (GET) or day.clear (POST) in process, as the CLI identity, over the dashboard's deps. */
async function withCapabilities(ctx: CommandContext, fn: (call: (id: "day.recent" | "day.clear", input: unknown) => Promise<ApiResult>) => Promise<number>): Promise<number> {
  const [{ buildUiParts }, { REGISTRY }, { callCapability, registryWrite }, { Withholder }] = await Promise.all([
    import("../../../compose.js"), import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
  ]);
  const parts = await buildUiParts(await ctx.load(), { identity: await ctx.identity() });
  // day.recent and day.clear read only the store.
  const d = parts as unknown as import("../../../ui/server.js").ServerDeps, w = new Withholder(parts.scanner);
  const clear = REGISTRY.capabilities.find((c) => c.id === "day.clear")!;
  try {
    return await fn((id, input) => (id === "day.recent" ? callCapability(REGISTRY, d, id, input, w) : registryWrite(REGISTRY, d, clear.path, input, w)));
  } finally {
    await parts.close();
  }
}
