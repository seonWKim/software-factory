import { canReadLocal, canMergeLocal } from "../../../shared/local-merge-sandbox.js";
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
               owner-approved local item for the branch's current head (a second run for the same head finds it) and
               the controller enters it in the merge queue, which lands it only after its merge check is green. A
               branch that conflicts with the base is refused at once with the conflicting files. Needs approve_merge
               (the owner check); logged with the CLI identity`,
  async run(args, ctx) {
    const parsed = parseLandArgs(args);
    if ("error" in parsed) {
      console.error(`${parsed.error}\n${USAGE}`);
      return 1;
    }
    // An ID, never a display name: the CLI identity, the one the owner check asks about.
    const { user } = await ctx.identity();
    return ctx.withStore(async (store, loaded) => {
      const refusal = await ctx.wiring.ownerRefusal(loaded, store, user, "approve_merge")();
      if (refusal !== null) {
        console.error(refusal);
        return 1;
      }
      // Imported here, not at the top: the dashboard modules are legacy to the CLI component (dependency-direction ratchet).
      const [{ landBranch }, { storeProjectResolver }] = await Promise.all([import("../../../ui/land-api.js"), import("../../../ui/settings-api.js")]);
      const { owner, name, path, base_branch } = loaded.config.repo;
      const project = (await storeProjectResolver(store, { owner, name })())?.key;
      if (!project) {
        console.error("no project key is stored yet; start the factory once first");
        return 1;
      }
      const sandbox = await new ctx.wiring.Plugins(loaded).sandbox();
      if (!canMergeLocal(sandbox) || !canReadLocal(sandbox)) {
        console.error("this factory's sandbox cannot read local branches, so a branch cannot be landed from here");
        return 1;
      }
      const git = {
        head: (branch: string) => sandbox.localBranch({ repo: path, branch }),
        conflicts: (branch: string) => sandbox.localConflicts({ repo: path, base_ref: base_branch, branch }),
      };
      const r = await landBranch({ store, git, user, project, base: base_branch }, parsed);
      if (!r.ok) {
        console.error(r.error);
        return 1;
      }
      console.log(`${r.created ? "queued" : "already queued"} ${r.id} for \`${parsed.branch}\` at ${r.head_sha.slice(0, 12)} as ${user}; the controller enters it in the merge queue on its next tick and it lands after a green merge check, see \`factory task show ${r.id}\``);
      return 0;
    });
  },
});
