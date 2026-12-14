import type { ReactNode } from "react";
import { API, type SpendView, type WorkersView, useApi } from "../api.js";
import { Badge } from "../components/ui/badge.js";
import { FOCUS } from "../components/ui/control.js";
import { LG_PX, useWide } from "../components/ui/parts.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";
import { usd } from "../views/spend.js";

/** From this window width up today's cost has room; from `lg` the working count; Needs you always. */
const COST_PX = 1280;
/** The cost moves slowly and its read sums 30 days of runs, so the bar asks once a minute. */
const COST_POLL_MS = 60_000;

/** One figure of the bar: a 32px link in quiet text; `waiting` puts it in the one tinted pill of the row. */
function Figure({ name, href, label, waiting = false, children }: { name: string; href: string; label: string; waiting?: boolean; children: ReactNode }) {
  return (
    <Link data-figure={name} href={href} aria-label={label} className={cn("inline-flex h-8 shrink-0 items-center rounded-control text-xs whitespace-nowrap text-text-2 tabular-nums hover:underline", FOCUS)}>
      {waiting ? <Badge level="needs_approval">{children}</Badge> : children}
    </Link>
  );
}

/**
 * The top bar's figures (design 09-dashboard-top-bar): how many agents work now, what today cost and how many things need
 * you, each a link to its page. A figure without room is not read either. Nothing shows before its read answers.
 */
export function StatusGroup({ needs }: { needs: number | undefined }) {
  const roomy = useWide(COST_PX);
  const wide = useWide(LG_PX);
  return (
    <nav aria-label={t("topbar.status")} className="flex shrink-0 items-center gap-x-3 empty:hidden">
      {wide && <Working />}
      {roomy && <CostToday />}
      {needs !== undefined && (
        <Figure name="needs" href={`${BASE}tasks`} label={t("topbar.needsLink", { count: needs })} waiting={needs > 0}>
          {t("topbar.needs", { count: needs })}
        </Figure>
      )}
    </nav>
  );
}

function Working() {
  const v = useApi<WorkersView>(API.workers).data;
  if (!v) return null;
  const count = v.workers.reduce((n, w) => n + w.running, 0);
  return <Figure name="working" href={`${BASE}health?tab=runners`} label={t("topbar.workingLink", { count })}>{t("topbar.working", { count })}</Figure>;
}

function CostToday() {
  const v = useApi<SpendView>(API.spend, COST_POLL_MS).data;
  if (!v) return null;
  const cost = usd(v.days.find((d) => d.day === v.today)?.cost_usd ?? 0);
  return <Figure name="cost" href={`${BASE}health?tab=spend`} label={t("topbar.costLink", { cost })}>{t("topbar.cost", { cost })}</Figure>;
}
