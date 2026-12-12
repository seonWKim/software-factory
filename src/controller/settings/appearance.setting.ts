// Design 08-settings (phase 2 of 3 of the Themes feature, RFC 0027 U1): the owner's dashboard appearance, one stored
// value shared by every browser and the chat: `mode` (system, light or dark; not the factory's `mode` setting), `theme`
// (a palette slug) and `see_through` (stored only for now). Owner only (OWNER_KEYS), set through appearance.write.

import { APPEARANCE_MODES, type Appearance, THEMES } from "../../shared/settings-keys.js";
import { defineSetting } from "../../shared/setting.js";

const SHAPE = `appearance must be {"mode": ${APPEARANCE_MODES.join("|")}, "theme": ${THEMES.join("|")}, "see_through": true|false}`;

/** The stored value: an object with exactly mode, theme and see_through, each one of its values; anything else throws. */
export function parseAppearance(value: unknown): Appearance {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(SHAPE);
  const { mode, theme, see_through, ...rest } = value as Record<string, unknown>;
  const ok = Object.keys(rest).length === 0 && (APPEARANCE_MODES as readonly unknown[]).includes(mode)
    && (THEMES as readonly unknown[]).includes(theme) && typeof see_through === "boolean";
  if (!ok) throw new Error(SHAPE);
  return { mode, theme, see_through } as Appearance;
}

export default defineSetting<Appearance>({
  key: "appearance",
  owner: "controller",
  type: "object",
  default: { mode: "system", theme: "gongbang", see_through: false },
  description: "The dashboard's look: light or dark (system, light, dark), the palette, and see-through panels.",
  applies: "the next page load, and at once on the page that changed it",
  direction: "free",
  changed_by: "runtime",
  scope: "global",
});
