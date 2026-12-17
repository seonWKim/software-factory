import { defineCommand } from "../../command.js";

// `factory keep-going [status | start [hours] | end]` (design 04-chat-agent): the chat's Keep going window, through the
// declared capabilities chat.keep-going, chat.keep-going.start and chat.keep-going.end only, in process, as the Chat
// page calls them (headless first, design 09-api-registry). Typed by the owner, so a start runs at once, as the card's
// Start does; the window changes the mode for the chat's own writes only.

const USAGE = "usage: npm run factory -- keep-going [status | start [hours] | end]";
const IDS = { status: "chat.keep-going", start: "chat.keep-going.start", end: "chat.keep-going.end" } as const;

/** The capability and input of the words given, or null when they are not a use of the command. */
function requestOf(args: readonly string[]): { id: (typeof IDS)[keyof typeof IDS]; input: Record<string, unknown> } | null {
  const [verb = "status", hours, ...rest] = args;
  if (rest.length > 0) return null;
  if (verb === "start") return hours === undefined ? { id: IDS.start, input: {} } : Number.isNaN(Number(hours)) ? null : { id: IDS.start, input: { hours: Number(hours) } };
  if (hours !== undefined || (verb !== "status" && verb !== "end")) return null;
  return { id: IDS[verb], input: {} };
}

export default defineCommand({
  names: ["keep-going"],
  usage: `  keep-going [status | start [hours] | end]
               the chat's Keep going window: status shows its end, start runs it for hours (default 1, at most 4;
               while one runs it extends it from now), end ends it now (owner only)`,
  async run(args, ctx) {
    const request = requestOf(args);
    if (request === null) {
      console.error(`${USAGE}\n\n${ctx.usage}`);
      return 1;
    }
    const [{ REGISTRY }, { callCapability, registryWrite }, { Withholder }] = await Promise.all([
      import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
    ]);
    const parts = await ctx.wiring.buildUiParts(await ctx.load(), { identity: await ctx.identity() });
    // The three read only the store, the clock, the pauses (the owner check) and the acting user.
    const d = parts as unknown as import("../../../ui/server.js").ServerDeps;
    const w = new Withholder(parts.scanner);
    try {
      const r = request.id === IDS.status
        ? await callCapability(REGISTRY, d, request.id, request.input, w)
        : await registryWrite(REGISTRY, d, REGISTRY.capabilities.find((c) => c.id === request.id)!.path, request.input, w);
      if (r.status !== 200) return (console.error((r.value as { error?: string }).error ?? `refused (${r.status})`), 1);
      console.log(lineOf(request.id, r.value));
      return 0;
    } finally {
      await parts.close();
    }
  },
});

/** The answer as one line. */
function lineOf(id: string, value: unknown): string {
  if (id === IDS.end) return (value as { ended: boolean }).ended ? "Keep going ended now" : "no Keep going window runs";
  const w = (value as { window: { ends_at: string } | null }).window;
  if (id === IDS.start) return `${(value as { extended: boolean }).extended ? "Keep going extended" : "Keep going started"} until ${w!.ends_at}`;
  return w === null ? "no Keep going window runs" : `Keep going until ${w.ends_at}`;
}
