import { SUB_TITLE } from "../components/ui/card.js";
import { CURRENT } from "../components/ui/parts.js";
import { type MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";
import { LINK_ROW } from "./sidebar.js";

// The three groups of Customize's second column (design 09-dashboard-shell): what configures the agents, by what it is
// for. Each row links to a page or tab that exists; no view is added or moved. Prompts has no page yet, so no row.

interface Group {
  id: string;
  heading: MessageKey;
  rows: readonly { label: MessageKey; to: string }[];
}

export const CUSTOMIZE_GROUPS: readonly Group[] = [
  {
    id: "agent",
    heading: "customize.agent",
    rows: [
      { label: "customize.models", to: "plugins?tab=models" },
      { label: "customize.skills", to: "plugins?tab=skills" },
      { label: "customize.mcp", to: "plugins?tab=mcp" },
      { label: "customize.tools", to: "plugins?tab=tools" },
      { label: "customize.plugins", to: "plugins" },
    ],
  },
  {
    id: "knowledge",
    heading: "customize.knowledge",
    rows: [
      { label: "customize.contexts", to: "settings?tab=integrations#contexts" },
      { label: "customize.rules", to: "rules" },
    ],
  },
  {
    id: "automation",
    heading: "customize.automation",
    rows: [
      { label: "customize.schedules", to: "calendar?tab=schedules" },
      { label: "customize.checks", to: "health?tab=checks" },
    ],
  },
];

/** The groups as headings (h3) over lists of links; `current` is the address of the open row, if any. */
export function CustomizeGroups({ current }: { current?: string }) {
  return (
    <div className="flex flex-col gap-4">
      {CUSTOMIZE_GROUPS.map((g) => (
        <section key={g.id} aria-labelledby={`customize-${g.id}`}>
          <h3 id={`customize-${g.id}`} className={cn(SUB_TITLE, "px-2 pb-1")}>{t(g.heading)}</h3>
          <ul className="space-y-1">
            {g.rows.map((r) => (
              <li key={r.label}>
                <Link href={BASE + r.to} aria-current={r.to === current ? "page" : undefined} className={cn(LINK_ROW, "px-2", r.to === current ? cn(CURRENT, "font-medium") : "hover:bg-surface-2")}>
                  {t(r.label)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
