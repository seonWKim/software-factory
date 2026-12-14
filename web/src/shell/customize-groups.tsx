import { SUB_TITLE } from "../components/ui/card.js";
import { CURRENT } from "../components/ui/parts.js";
import { type MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";
import { LINK_ROW } from "./sidebar.js";

// The groups beside Rules, Plugins and Settings (design 09-dashboard-shell): what configures the agents, by what it is
// for, then the Settings tabs. Each row links to a page or tab that exists; no view is added or moved. Prompts has no
// page yet, and Suggestions stays a Plugins tab, so neither has a row.

interface Group {
  id: string;
  heading: MessageKey;
  rows: readonly { label: MessageKey; to: string }[];
}

const GROUPS: readonly Group[] = [
  {
    id: "agent",
    heading: "nav.group.agent",
    rows: [
      { label: "plugins.tabModels", to: "plugins?tab=models" },
      { label: "plugins.tabSkills", to: "plugins?tab=skills" },
      { label: "plugins.tabMcp", to: "plugins?tab=mcp" },
      { label: "plugins.tabTools", to: "plugins?tab=tools" },
      { label: "page.plugins", to: "plugins" },
    ],
  },
  {
    id: "knowledge",
    heading: "nav.group.knowledge",
    rows: [
      { label: "nav.row.contexts", to: "settings?tab=integrations#contexts" },
      { label: "page.rules", to: "rules" },
    ],
  },
  {
    id: "automation",
    heading: "nav.group.automation",
    rows: [
      { label: "calendarTabs.schedules", to: "calendar?tab=schedules" },
      { label: "nav.row.checks", to: "health?tab=checks" },
    ],
  },
  {
    id: "settings",
    heading: "page.settings",
    rows: [
      { label: "settings.tabGeneral", to: "settings?tab=general" },
      { label: "settings.tabIntegrations", to: "settings?tab=integrations" },
      { label: "settings.tabAdvanced", to: "settings?tab=advanced" },
    ],
  },
];

/** The groups as headings (h3) over lists of links; `current` is the open view's address without /app/. */
export function CustomizeGroups({ current }: { current: string }) {
  return (
    <div className="flex flex-col gap-4">
      {GROUPS.map((g) => (
        <section key={g.id} aria-labelledby={`customize-${g.id}`}>
          <h3 id={`customize-${g.id}`} className={cn(SUB_TITLE, "px-2 pb-1")}>{t(g.heading)}</h3>
          <ul className="space-y-1">
            {g.rows.map((r) => {
              const open = r.to !== "plugins" && r.to.split("#")[0] === current;
              return (
                <li key={r.label}>
                  <Link href={BASE + r.to} aria-current={open ? "page" : undefined} className={cn(LINK_ROW, "px-2", open ? cn(CURRENT, "font-medium") : "hover:bg-surface-2")}>
                    {t(r.label)}
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
