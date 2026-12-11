import { defineCommand } from "../../command.js";

const USAGE = "usage: factory land <branch> [--title <t>]";

/** `<branch> [--title <t>]` as typed: the branch and the optional title, or the reason it cannot be read. */
function parseLandArgs(args: readonly string[]): { branch: string; title?: string } | { error: string } {
  const [branch, ...rest] = args;
  if (!branch || branch.startsWith("-")) return { error: "land needs one local branch name" };
  if (rest.length === 0) return { branch };
  return rest.length === 2 && rest[0] === "--title" && rest[1]?.trim() ? { branch, title: rest[1] } : { error: "land takes only --title <t> after the branch" };
}

export default defineCommand({
  names: ["land"],
  usage: `  land <branch> [--title <t>]
               land a hand-built local branch through the merge queue (use this instead of pushing it to the base
               branch: a direct push moves the base under the queue and restarts its running checks): stores one
               owner-approved local item for the branch's current head (a second run for the same head finds it),
               reviews it first, and the controller then enters it in the merge queue, which lands it only after its
               merge check is green. A branch that conflicts with the base is refused at once with the conflicting
               files. Needs approve_merge (the owner check); logged with the CLI identity`,
  async run(args, ctx) {
    const parsed = parseLandArgs(args);
    if ("error" in parsed) {
      console.error(`${parsed.error}\n${USAGE}`);
      return 1;
    }
    // The land.branch capability, called in process over the dashboard's deps (headless first): the same request as
    // POST /api/v1/land, as the CLI identity. Imported here: the dashboard modules are legacy to the CLI component.
    const [{ buildUiParts }, { REGISTRY }, { registryWrite }, { Withholder }] = await Promise.all([
      import("../../../compose.js"), import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
    ]);
    const parts = await buildUiParts(await ctx.load(), { identity: await ctx.identity() });
    try {
      const d = parts as unknown as import("../../../ui/server.js").ServerDeps;
      const r = await registryWrite(REGISTRY, d, "/api/v1/land", parsed, new Withholder(parts.scanner));
      const v = r.value as { error?: string; work_item_id?: string; created?: boolean; head_sha?: string };
      if (r.status !== 200) {
        console.error(v.error ?? `refused (${r.status})`);
        return 1;
      }
      console.log(`${v.created ? "queued" : "already queued"} ${v.work_item_id} for \`${parsed.branch}\` at ${String(v.head_sha).slice(0, 12)}: it is reviewed first, then enters the merge queue and lands after a green merge check, see \`factory task show ${v.work_item_id}\``);
      return 0;
    } finally {
      await parts.close();
    }
  },
});
