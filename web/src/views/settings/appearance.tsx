import { useEffect } from "react";
import { Card } from "../../components/ui/card.js";
import { Chip } from "../../components/ui/chip.js";
import { Field } from "../../components/ui/field.js";
import { SegmentedControl } from "../../components/ui/segmented-control.js";
import { Switch } from "../../components/ui/switch.js";
import { type MessageKey } from "../../i18n/en.js";
import { t } from "../../i18n/index.js";
import { SETTINGS_INTRO } from "./rows.js";
import { THEMES, type ThemeChoice, type ThemeName, chooseAppearance, chooseTheme, useAppearance } from "../../theme.js";

/** Settings' Appearance anchor: `settings#appearance`. */
const APPEARANCE_ANCHOR = "appearance";

const THEME_LABEL: Record<ThemeName, MessageKey> = {
  gongbang: "theme.gongbang",
  nord: "theme.nord",
  "rose-pine": "theme.rosePine",
  gruvbox: "theme.gruvbox",
  "high-contrast": "theme.highContrast",
  "color-blind-safe": "theme.colorBlindSafe",
};

/** Two dots, accent and text, on the background of one mode of a theme. */
function Half({ theme, dark }: { theme: ThemeName; dark: boolean }) {
  return (
    <span data-theme={theme} className={dark ? "dark flex gap-1 bg-bg p-1" : "flex gap-1 bg-bg p-1"}>
      <span className="size-2 rounded-pill bg-accent" />
      <span className="size-2 rounded-pill bg-text-1" />
    </span>
  );
}

/** A theme's own colours, light then dark: each half sets `data-theme` (tokens.css has a block for every theme). */
function ThemePreview({ theme }: { theme: ThemeName }) {
  return (
    <span data-theme-preview={theme} className="flex overflow-hidden rounded-pill border border-border">
      <Half theme={theme} dark={false} />
      <Half theme={theme} dark />
    </span>
  );
}

/**
 * The stored appearance (design 09-dashboard-settings): the mode (System, Light or Dark) in one SegmentedControl,
 * the six themes as Chips, and the See-through panels Switch. Every choice applies at once on every page and is
 * saved through appearance.write.
 */
export function AppearanceSection() {
  const look = useAppearance();
  // Opened from the top bar's More menu (`#appearance`): the card scrolls into view once drawn.
  useEffect(() => {
    if (window.location.hash === `#${APPEARANCE_ANCHOR}`) document.getElementById(APPEARANCE_ANCHOR)?.scrollIntoView?.();
  }, []);
  return (
    <Card id={APPEARANCE_ANCHOR} title={t("theme.title")}>
      <p className={SETTINGS_INTRO}>{t("theme.hint")}</p>
      <div className="flex flex-col gap-6">
        <SegmentedControl<ThemeChoice>
          label={t("theme.mode")}
          options={[
            { id: "system", label: t("theme.system") },
            { id: "light", label: t("theme.light") },
            { id: "dark", label: t("theme.dark") },
          ]}
          value={look.mode}
          onChange={chooseTheme}
        />
        <Field label={t("theme.label")}>
          <div className="flex flex-wrap gap-2">
            {THEMES.map((theme) => (
              <Chip key={theme} data-theme-chip={theme} pressed={look.theme === theme} preview={<ThemePreview theme={theme} />} onClick={() => chooseAppearance({ theme })}>
                {t(THEME_LABEL[theme])}
              </Chip>
            ))}
          </div>
        </Field>
        <Field label={t("theme.seeThrough")} help={t("theme.seeThroughHint")}>
          <Switch aria-label={t("theme.seeThrough")} checked={look.see_through} onCheckedChange={(see_through) => chooseAppearance({ see_through })} />
        </Field>
      </div>
    </Card>
  );
}
