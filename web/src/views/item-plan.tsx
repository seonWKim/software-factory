import { useQueryClient } from "@tanstack/react-query";
import { API, type ItemDetail, type PhaseRow } from "../api.js";
import { StatusBadge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Clamp } from "../components/ui/clamp.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import { ListRow } from "../components/ui/list-row.js";
import { groupOf } from "../../../src/shared/states.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { itemPath } from "../pages.js";
import { useCommandSend } from "./command-send.js";

// The item page's Plan tab (docs/design/09-dashboard-item.md): the Goal and Approach from the item read's `plan`, then
// the Phases checklist, each row with its state and its one next step: Open, or Retry for a failed phase (the item
// command `retry`, sent for that phase's own item). An item that is not split shows one row, itself.

/** The rows of the Phases card: a split parent's phases, else the item itself as the one phase. */
function rowsOf(item: ItemDetail["item"]): PhaseRow[] {
  if (item.phases && item.phases.length > 0) return item.phases;
  return [{ id: item.id, phase: 1, title: item.title, stage: item.stage, source: item.source, item_phase: item.item_phase, held_behind: null }];
}

function PhaseItem({ row, parentId, own }: { row: PhaseRow; parentId: string; own: boolean }) {
  const client = useQueryClient();
  const { on, busy, local, send } = useCommandSend(row.id);
  const done = groupOf(row.item_phase) === "finished";
  const retry = async () => {
    if (await send("retry", "")) await client.invalidateQueries({ queryKey: [API.item(parentId)] });
  };
  const sent = local.retry !== undefined && !("error" in local.retry);
  const held = row.held_behind !== null && !done;
  return (
    <ListRow
      data-phase={row.phase}
      leading={<span aria-hidden="true" className={cn("text-sm", done ? "text-ok" : "text-text-3")}>{done ? "✓" : "○"}</span>}
      title={<p className="min-w-0 break-words text-sm font-medium" data-raw>{row.title ?? row.source.id}</p>}
      details={<>
        <StatusBadge state={row.item_phase} />
        {held && <span>{t("item.planHeld", { phase: row.held_behind ?? 0 })}</span>}
        {local.retry && "error" in local.retry && <span role="alert" className="text-bad">{local.retry.error}</span>}
      </>}
      action={row.item_phase === "failed" ? (
        <Button variant="secondary" disabled={!on || busy || sent} onClick={() => void retry()}>{t("item.retry")}</Button>
      ) : own ? undefined : (
        <Link href={itemPath(row.id)} className={LINK_CLASS}>{t("item.open")}</Link>
      )}
    />
  );
}

export function ItemPlan({ item }: { item: ItemDetail["item"] }) {
  const rows = rowsOf(item);
  const own = !(item.phases && item.phases.length > 0);
  return (
    <div data-item-plan className="flex flex-col gap-6 *:mt-0">
      {item.plan && (
        <>
          <Card title={t("item.goal")}>
            <p data-plan-goal className="text-sm text-pretty break-words" data-raw>{item.plan.goal}</p>
          </Card>
          {item.plan.approach && (
            <Card title={t("item.approach")}>
              <Clamp data-plan-approach className="text-sm" data-raw>{item.plan.approach}</Clamp>
            </Card>
          )}
        </>
      )}
      <Card title={t("item.phases")} count={rows.length}>
        <ol aria-label={t("item.phases")} className="divide-y divide-border">
          {rows.map((r) => <PhaseItem key={r.id} row={r} parentId={item.id} own={own} />)}
        </ol>
      </Card>
    </div>
  );
}
