// The Computer capability (design 05-computer-use, 09-api-registry): computer.run, the one way the dashboard, the chat
// and the CLI act on the owner's desktop. The run loop is src/computer/computer-run.ts; it imports nothing but types and
// node:crypto, so scripts/gen-api.mjs loads it with Node's type stripping. Without confirm it answers the plan and runs
// nothing; with it, the owner's one Confirm for the whole plan, the actions run in order. With plugins.computer left out
// (settings.computer null or absent) it refuses with 404, naming plugins.computer.

import { ACTION_KINDS as KINDS, runComputer } from "../../computer/computer-run.js";
import type { Computer } from "../../interfaces/computer.js";
import { type Declared, declare, refuse } from "../registry.js";
import { array, boolean, integer, nullable, object, oneOf, optional, string } from "../schema.js";

declare module "../../ui/settings-api.js" {
  interface UiSettings {
    /** The selected Computer plugin (compose.ts buildUiParts); null or absent while plugins.computer is left out. */
    computer?: Computer | null;
    /** computer.banks from factory.config.json (compose.ts buildUiParts): a front window naming one stops computer.run. */
    computer_banks?: readonly string[];
  }
}

const ACTION = object({
  kind: oneOf(KINDS), x: optional(integer()), y: optional(integer()), dx: optional(integer()), dy: optional(integer()),
  button: optional(oneOf(["left", "right"] as const)), text: optional(string()), keys: optional(string()), app: optional(string()),
});
const OBSERVATION = object({
  step: integer(), kind: oneOf(KINDS),
  screenshot: optional(object({ image: string(), width: integer(), height: integer() })),
  apps: optional(array(object({ name: string(), front: boolean(), window_title: string() }))),
});
/** The most actions one run takes. */
const ACTIONS_MAX = 50;

export const COMPUTER: readonly Declared[] = [
  declare({
    id: "computer.run", area: "computer",
    description: `Act on the owner's desktop through the selected Computer plugin: a list of actions (screenshot, click, type, key, scroll, move, list_apps, focus_app; at most ${ACTIONS_MAX}). Without confirm it answers the plan and runs nothing; with confirm (one Confirm for the whole plan) it runs them in order and answers what each screenshot and app list showed, after the egress scan. A skip-listed app in front (Mail, Messages, Keychain Access, 1Password, Bitwarden, or a window naming a listed bank), secret-like text to type or a scan finding stops the run with a reason. 400 for a bad action, 403 for anyone but the owner, 404 while plugins.computer is left out, 409 while another computer run is active.`,
    permission: "owner", method: "POST", path: "/api/v1/computer/run",
    input: object({ actions: array(ACTION), confirm: optional(boolean()) }),
    output: object({ status: oneOf(["planned", "done", "stopped"] as const), plan: array(string()), observations: array(OBSERVATION), reason: nullable(string()) }),
    run: async (c, i) => {
      if (i.actions.length > ACTIONS_MAX) return refuse(400, `Give at most ${ACTIONS_MAX} actions.`);
      const r = await runComputer({ computer: c.d.settings?.computer ?? null, store: c.d.store, scanner: c.d.scanner, banks: c.d.settings?.computer_banks ?? [] }, i.actions, i.confirm === true);
      return "refused" in r ? refuse(r.status, r.refused) : r;
    },
  }),
];
