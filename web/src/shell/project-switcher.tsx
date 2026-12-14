import { ChevronDown, Folder } from "lucide-react";
import { useRef, useState } from "react";
import { API, useApi } from "../api.js";
import type { ProjectsListOutput } from "../api/generated.js";
import { CURRENT, ErrorNote, HOVER_FILL, Loading } from "../components/ui/parts.js";
import { ChipButton, Popover } from "../components/ui/popover.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";
import { LINK_ROW } from "./sidebar.js";

const TASKS = `${BASE}tasks`;

/**
 * The top bar's project switcher (design 09-dashboard-top-bar): a chip whose popover lists the active projects, each a
 * link to Tasks filtered to it, after All projects. The chip always says Projects: the filter belongs to the Tasks page,
 * which changes it in place, so a name here would be wrong on every other page.
 */
export function ProjectSwitcher() {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <div className="flex shrink-0">
      <ChipButton
        ref={anchor}
        open={open}
        aria-label={t("topbar.projects")}
        onClick={() => setOpen(!open)}
        className={cn("h-8 items-center gap-1.5 px-2 text-sm font-medium aria-expanded:bg-surface-2", HOVER_FILL)}
      >
        <Folder aria-hidden className="size-4 shrink-0" />
        <span className="max-sm:hidden">{t("topbar.projects")}</span>
        <ChevronDown aria-hidden className="size-3.5 shrink-0 text-text-2 max-sm:hidden" />
      </ChipButton>
      {open && (
        <Popover anchor={anchor} placement="below" title={t("topbar.projects")} onClose={close}>
          <ProjectList onPick={close} />
        </Popover>
      )}
    </div>
  );
}

/** The links; read when the popover opens, not polled. */
function ProjectList({ onPick }: { onPick: () => void }) {
  const q = useApi<ProjectsListOutput>(API.projects, false);
  if (q.isError) return <ErrorNote error={q.error} />;
  if (!q.data) return <Loading rows={2} label="loading.tasks" onRetry={() => void q.refetch()} />;
  // Tasks' own tabs change the filter in the address, so it is read there each time the list opens.
  const picked = location.pathname === TASKS ? (new URLSearchParams(location.search).get("project") ?? "") : null;
  const rows = [{ slug: "", name: t("tasks.allProjects") }, ...q.data.projects];
  return (
    <ul aria-label={t("topbar.projects")} className="-mx-2 space-y-1">
      {rows.map((p) => (
        <li key={p.slug}>
          <Link
            href={p.slug === "" ? TASKS : `${TASKS}?project=${encodeURIComponent(p.slug)}`}
            aria-current={p.slug === picked ? "true" : undefined}
            onClick={onPick}
            className={cn(LINK_ROW, "px-2 wrap-anywhere", p.slug === picked ? CURRENT : HOVER_FILL)}
          >
            {p.name}
          </Link>
        </li>
      ))}
    </ul>
  );
}
