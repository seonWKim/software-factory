import { type CommandContext, defineCommand } from "../../command.js";

// `factory suggestions list|answer` (phase 1 of 3 of local-task-tk_022dfa9e): the factory's suggestions to its owner,
// through the declared capabilities suggestions.list and suggestions.answer only, in process (headless first, design
// 09-api-registry). Never the store directly. The answer acts as the CLI identity: cli_user, else git user.email, else
// the OS user, else anonymous.

const USAGE = `usage: npm run factory -- suggestions list
usage: npm run factory -- suggestions answer <id> accept|dismiss [reason]`;

interface Listed { suggestions: { id: string; kind: string; state: string; created_at: string; title: string }[] }
interface Answered { answered: boolean; suggestion: { id: string; state: string } }
type ApiResult = import("../../../ui/api.js").ApiResult;
type Call = { list(): Promise<ApiResult>; answer(input: { id: string; answer: string; reason?: string | undefined }): Promise<ApiResult> };

export default defineCommand({
  names: ["suggestions"],
  usage: `  suggestions list
               the factory's suggestions, newest first: the time, the id, the kind, the state and the title, one line each
  suggestions answer <id> accept|dismiss [reason]
               accepts or dismisses a new suggestion, with an optional reason; one already answered keeps its answer`,
  async run(args, ctx) {
    const [sub, ...rest] = args;
    const answer = sub === "answer" && rest.length >= 2 ? { id: rest[0]!, answer: rest[1]!, reason: rest.slice(2).join(" ") || undefined } : null;
    if (!((sub === "list" && rest.length === 0) || answer !== null)) {
      console.error(`${USAGE}\n\n${ctx.usage}`);
      return 1;
    }
    return withCapabilities(ctx, async (call) => {
      if (answer !== null) {
        const r = await call.answer(answer);
        if (r.status !== 200) return fail(r);
        const { answered, suggestion } = r.value as Answered;
        console.log(answered ? `${suggestion.id}: ${suggestion.state}` : `${suggestion.id} was already answered: ${suggestion.state}`);
        return 0;
      }
      const r = await call.list();
      if (r.status !== 200) return fail(r);
      const { suggestions } = r.value as Listed;
      for (const s of suggestions) console.log(`${s.created_at}  ${s.id}  ${s.kind}  ${s.state}  ${s.title}`);
      if (suggestions.length === 0) console.log("no suggestions");
      return 0;
    });
  },
});

const fail = (r: ApiResult): number => (console.error((r.value as { error?: string }).error ?? `refused (${r.status})`), 1);

/** Runs `fn` with calls of suggestions.list (GET) and suggestions.answer (POST, as the CLI identity) in process, over the configured store. */
async function withCapabilities(ctx: CommandContext, fn: (call: Call) => Promise<number>): Promise<number> {
  const [{ buildUiParts }, { REGISTRY }, { callCapability, callWrite }, { Withholder }] = await Promise.all([
    import("../../../compose.js"), import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
  ]);
  const identity = await ctx.identity();
  const parts = await buildUiParts(await ctx.load(), { identity });
  // Both capabilities read only the store, the clock and the scanner.
  const d = parts as unknown as import("../../../ui/server.js").ServerDeps, w = new Withholder(parts.scanner);
  try {
    return await fn({
      list: () => callCapability(REGISTRY, d, "suggestions.list", {}, w),
      answer: (input) => callWrite(REGISTRY, d, "suggestions.answer", input, identity.user),
    });
  } finally {
    await parts.close();
  }
}
