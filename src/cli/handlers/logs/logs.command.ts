import { defineCommand } from "../../command.js";

// `factory logs tail <source> [lines]` (design 04-chat-agent): the last lines of a process log, through the declared
// capability logs.tail only, in process, as the chat's call_feature and the dashboard call it (headless first, design
// 09-api-registry): the same input check, the same cut and the same Withholder. Read only.

const USAGE = "usage: npm run factory -- logs tail <controller|worker|loop> [lines]";

interface Tail { source: string; lines: string[]; truncated: boolean }

export default defineCommand({
  names: ["logs"],
  usage: `  logs tail <controller|worker|loop> [lines]
               the last lines of a process log of the state folder (default 100, at most 1000), secrets withheld`,
  async run(args, ctx) {
    const [sub, source, count, ...rest] = args;
    const lines = count === undefined ? undefined : Number(count);
    if (sub !== "tail" || source === undefined || rest.length > 0 || (lines !== undefined && !Number.isSafeInteger(lines))) {
      console.error(`${USAGE}\n\n${ctx.usage}`);
      return 1;
    }
    const [{ REGISTRY }, { callCapability }, { Withholder }] = await Promise.all([
      import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
    ]);
    const parts = await ctx.wiring.buildUiParts(await ctx.load(), { identity: await ctx.identity() });
    // logs.tail reads only the settings' log folder; the scanner withholds.
    const d = parts as unknown as import("../../../ui/server.js").ServerDeps;
    try {
      const r = await callCapability(REGISTRY, d, "logs.tail", { source, ...(lines !== undefined && { lines }) }, new Withholder(parts.scanner));
      if (r.status !== 200) return (console.error((r.value as { error?: string }).error ?? `refused (${r.status})`), 1);
      const tail = r.value as Tail;
      if (tail.truncated) console.log(`(older lines of the ${tail.source} log left out)`);
      for (const l of tail.lines) console.log(l);
      if (tail.lines.length === 0) console.log(`the ${tail.source} log has no lines`);
      return 0;
    } finally {
      await parts.close();
    }
  },
});
