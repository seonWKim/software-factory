// The land capability (design 10-event-driven, the merge queue): `land.branch`, POST /api/v1/land, puts a hand-built
// local branch into the merge queue as an owner-approved item, as `factory land <branch> [--title <t>]`. The CLI, chat
// and dashboard call this one declaration. The handler stays in src/ui/land-api.ts, imported inside the run so
// scripts/gen-api.mjs never loads it. A page whose server has no sandbox wired for it answers 405.
import { type Declared, declare } from "../registry.js";
import { type Answer, wiredPost } from "../legacy.js";
import { jsonObject, object, optional, string } from "../schema.js";

// Typed in place, so this file imports no module of the dashboard server (dependency-direction ratchet).
type ServerDeps = import("../../ui/server.js").ServerDeps;
type UiLand = import("../../ui/land-api.js").UiLand;
const landOf = (d: ServerDeps): UiLand | undefined => (d as ServerDeps & { land?: UiLand }).land;

export const LAND: readonly Declared[] = [
  declare({
    id: "land.branch", area: "land", permission: "owner", method: "POST", path: "/api/v1/land",
    description: "Land a hand-built local branch through the merge queue, as `factory land <branch> [--title <t>]`: one owner-approved local item per branch head " +
      "(a second run for the same head finds it), entered in the queue, which lands it only after its merge check is green. 400 for no branch, " +
      "403 for anyone but the owner, 409 for a missing branch or one that conflicts with the base (the answer names the conflicting files).",
    input: object({ branch: string(), title: optional(string()) }), output: jsonObject(),
    run: wiredPost((d) => landOf(d) !== undefined, async (d, i: Answer) => (await import("../../ui/land-api.js")).landPost(landOf(d)!, i)),
  }),
];
