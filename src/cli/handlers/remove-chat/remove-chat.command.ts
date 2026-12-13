import { defineCommand } from "../../command.js";

// `factory remove-chat <session id>` (design 04-chat-agent): removes one of the owner's chats for good, through the
// declared capability chats.remove only, in process, as the Chat page calls it (headless first, design 09-api-registry).

const USAGE = "usage: npm run factory -- remove-chat <session id>";

export default defineCommand({
  names: ["remove-chat"],
  usage: `  remove-chat <session id>
               removes one chat for good, its messages and images (owner only); the id is in the chat's address
               (?session=). What it cost stays counted. Refused while the chat is answering`,
  async run(args, ctx) {
    const [session_id, ...rest] = args;
    if (session_id === undefined || rest.length > 0) {
      console.error(`${USAGE}\n\n${ctx.usage}`);
      return 1;
    }
    const [{ REGISTRY }, { registryWrite }, { Withholder }] = await Promise.all([
      import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
    ]);
    const parts = await ctx.wiring.buildUiParts(await ctx.load(), { identity: await ctx.identity() });
    // chats.remove reads only the store and the pauses (the owner check).
    const d = parts as unknown as import("../../../ui/server.js").ServerDeps;
    const path = REGISTRY.capabilities.find((c) => c.id === "chats.remove")!.path;
    try {
      const r = await registryWrite(REGISTRY, d, path, { session_id }, new Withholder(parts.scanner));
      if (r.status !== 200) return (console.error((r.value as { error?: string }).error ?? `refused (${r.status})`), 1);
      console.log((r.value as { removed: boolean }).removed ? `removed ${session_id}` : `${session_id} was already removed`);
      return 0;
    } finally {
      await parts.close();
    }
  },
});
