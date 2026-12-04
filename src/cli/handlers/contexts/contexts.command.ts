import type { ApiResult } from "../../../ui/api.js";
import type { ServerDeps } from "../../../ui/server.js";
import { type CommandContext, defineCommand } from "../../command.js";

// `factory contexts list|add|remove|enable|disable` (design 08-contexts): the owner's context folders, through the
// declared capabilities contexts.list and contexts.set only, in process, as the Settings page's Contexts section
// calls them (headless first, design 09-api-registry). add, remove, enable and disable read the effective list,
// change it and set it whole: contexts.set checks every entry with the load rules and writes nothing on a refusal.
// enable and disable write the entry's `enabled` field; a contexts_enabled switch for the name still wins over it.

const USAGE = `usage: npm run factory -- contexts list
usage: npm run factory -- contexts add <name> <path>
usage: npm run factory -- contexts remove <name>
usage: npm run factory -- contexts enable <name>
usage: npm run factory -- contexts disable <name>`;

interface Listed { source: "file" | "settings"; contexts: { name: string; path: string; enabled: boolean; on: boolean }[] }
type Entry = { name: string; path: string; enabled: boolean };

/** The list after one change, or why it cannot be made. */
function changed(all: readonly Entry[], sub: string, rest: readonly string[]): Entry[] | string {
  const [name, path] = rest;
  const has = all.some((e) => e.name === name);
  if (sub === "add") return has ? `a context named ${name} is already listed` : [...all, { name: name!, path: path!, enabled: true }];
  if (!has) return `no context named ${name}`;
  if (sub === "remove") return all.filter((e) => e.name !== name);
  return all.map((e) => (e.name === name ? { ...e, enabled: sub === "enable" } : e));
}

const line = (c: Listed["contexts"][number]): string =>
  `${c.name}  ${c.path}  ${c.on ? "on" : "off"}${c.on !== c.enabled ? ` (enabled ${c.enabled}; contexts_enabled switches it ${c.on ? "on" : "off"})` : ""}`;

function print(l: Listed): void {
  console.log(`contexts from ${l.source === "settings" ? "the owner's runtime list" : "the config file"}:`);
  for (const c of l.contexts) console.log(`  ${line(c)}`);
  if (l.contexts.length === 0) console.log("  none");
}

export default defineCommand({
  names: ["contexts"],
  usage: `  contexts list
               the context folders the chat reads: each one's name, real path and whether it is on, and whether the
               list is the config file's or the owner's runtime list
  contexts add <name> <path> | remove <name> | enable <name> | disable <name>
               changes the owner's runtime list (owner only; the next chat turn reads it, with no restart). The path is
               absolute or ~/ and is checked with the load rules: a refused entry writes nothing. Never writes into a folder`,
  async run(args, ctx) {
    const [sub, ...rest] = args;
    const ok = sub === "list" ? rest.length === 0 : sub === "add" ? rest.length === 2 : ["remove", "enable", "disable"].includes(sub ?? "") && rest.length === 1;
    if (!ok) {
      console.error(`${USAGE}\n\n${ctx.usage}`);
      return 1;
    }
    return withCapabilities(ctx, async (call) => {
      const now = await call("contexts.list", {});
      if (now.status !== 200) return fail(now);
      const listed = now.value as Listed;
      if (sub === "list") return (print(listed), 0);
      const next = changed(listed.contexts.map(({ name, path, enabled }) => ({ name, path, enabled })), sub!, rest);
      if (typeof next === "string") return (console.error(next), 1);
      const r = await call("contexts.set", { contexts: next });
      if (r.status !== 200) return fail(r);
      print(r.value as Listed);
      return 0;
    });
  },
});

const fail = (r: ApiResult): number => (console.error((r.value as { error?: string }).error ?? `refused (${r.status})`), 1);

/** Runs `fn` with a call of contexts.list (GET) or contexts.set (POST) in process, as the CLI identity, over the dashboard's deps. */
async function withCapabilities(ctx: CommandContext, fn: (call: (id: "contexts.list" | "contexts.set", input: unknown) => Promise<ApiResult>) => Promise<number>): Promise<number> {
  const [{ buildUiParts }, { REGISTRY }, { callCapability, registryWrite }, { Withholder }] = await Promise.all([
    import("../../../compose.js"), import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
  ]);
  const parts = await buildUiParts(await ctx.load(), { identity: await ctx.identity() });
  // contexts.list and contexts.set read only the store, the settings (contexts, base) and the pauses (the owner check).
  const d = parts as unknown as ServerDeps, w = new Withholder(parts.scanner);
  const set = REGISTRY.capabilities.find((c) => c.id === "contexts.set")!;
  try {
    return await fn((id, input) => (id === "contexts.list" ? callCapability(REGISTRY, d, id, input, w) : registryWrite(REGISTRY, d, set.path, input, w)));
  } finally {
    await parts.close();
  }
}
