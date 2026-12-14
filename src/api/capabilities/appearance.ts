// The appearance capabilities (design 08-settings, 09-dashboard-shell): appearance.read and appearance.write get and
// set the owner's stored `appearance` setting (src/controller/settings/appearance.setting.ts): mode (system, light or
// dark), theme (a palette slug) and see_through. The dashboard's theme.ts and the chat's appearance_set (through the
// registry's callWrite as the owner) call them; there is no other copy of the choice but the browser's paint-before-load
// one. A write sets the fields it names and keeps the rest, stored as the acting user, as suggestions.answer does.
// Handlers outside src/api/ are imported inside each run, so scripts/gen-api.mjs never loads them.

import { APPEARANCE_MODES, THEMES } from "../../shared/settings-keys.js";
import { type CapabilityCtx, type Declared, declare, refuse } from "../registry.js";
import { boolean, object, oneOf, optional } from "../schema.js";

const VALUE = object({ mode: oneOf(APPEARANCE_MODES), theme: oneOf(THEMES), see_through: boolean() });

const stored = async (c: CapabilityCtx) => ({ ...(await (await import("../../ui/settings-api.js")).effectiveGlobal(c.d, "appearance")).value });

export const APPEARANCE: readonly Declared[] = [
  declare({
    id: "appearance.read", area: "appearance",
    description: "The dashboard's appearance: mode (system, light or dark), theme (gongbang, nord, rose-pine, gruvbox, high-contrast or color-blind-safe) and see_through. Defaults: system, gongbang, false.",
    permission: "read", method: "GET", path: "/api/v1/appearance", input: object({}), output: VALUE,
    run: (c) => stored(c),
  }),
  declare({
    id: "appearance.write", area: "appearance", without_asking: true,
    description: "Set the dashboard's appearance, such as theme nord for \"use Nord\": any of mode, theme and see_through; a field left out keeps its value. 400 for an unknown mode or theme, 503 with no acting user.",
    permission: "owner", method: "POST", path: "/api/v1/appearance",
    input: object({ mode: optional(oneOf(APPEARANCE_MODES)), theme: optional(oneOf(THEMES)), see_through: optional(boolean()) }), output: VALUE,
    run: async (c, i) => {
      const by = c.d.commands?.actor; // the page's acting user, or the owner a chat write runs as (callWrite)
      if (!by) return refuse(503, "No acting user: set ui.user_id, or open the dashboard on this machine.");
      const next = { ...(await stored(c)), ...Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) };
      await c.d.store.setSettingOverride({ key: "appearance", project: "", value: JSON.stringify(next), actor: by });
      return next;
    },
  }),
];
