import { useQuery } from "@tanstack/react-query";
import { Clock, GitMerge, Hourglass, Lightbulb, ListChecks, type LucideIcon, MessageCircleQuestion, Play, TriangleAlert } from "lucide-react";
import { useId, useState } from "react";
import { stateLabel, stateTone } from "../../../src/shared/states.js";
import { API, type Overview, useApi } from "../api.js";
import { type ChatStartersOutput, chatStarters } from "../api/generated.js";
import { ActionCard, ActionCardPlaceholder } from "../components/ui/action-card.js";
import { BrandMark } from "../components/ui/brand.js";
import { SUB_TITLE } from "../components/ui/card.js";
import { cn } from "../lib/cn.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import type { MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { Link } from "../nav.js";
import { BASE, itemPath } from "../pages.js";
import { ModelCredentialDialog } from "./model-credential-dialog.js";

// The empty chat's start screen (design 09-dashboard-chat): the mark, one line and the cards of chat.starters. The
// server picks and orders the rows; this file puts the ones that wait on the owner first and says why each is here.

type Starter = ChatStartersOutput["starters"][number];

/**
 * What a card says for an item's state: its icon, why it is here, and whether it waits on the owner (`yours`: the states
 * whose rows carry a need, WITH_NEED in src/ui/priority.ts).
 */
const STATE: Readonly<Record<string, { icon: LucideIcon; reason: MessageKey; yours?: true }>> = {
  ready_to_merge: { icon: GitMerge, reason: "start.merge", yours: true },
  needs_approval: { icon: ListChecks, reason: "start.approve", yours: true },
  needs_you: { icon: MessageCircleQuestion, reason: "start.answer", yours: true },
  needs_triage: { icon: MessageCircleQuestion, reason: "start.answer", yours: true },
  failed: { icon: TriangleAlert, reason: "start.failed", yours: true },
  stuck: { icon: TriangleAlert, reason: "start.stuck" },
  running: { icon: Play, reason: "start.running" },
  queued: { icon: Clock, reason: "start.queued" },
  held: { icon: Hourglass, reason: "start.held" },
  blocked_by_task: { icon: Hourglass, reason: "start.blocked" },
};

const GRID = "grid w-full gap-2 sm:grid-cols-2 sm:gap-3";

const yours = (row: Starter): boolean => row.kind === "system" || (row.kind === "item" && STATE[row.state]?.yours === true);

/** The system row that opens the credential dialog; the others link to the Tasks page. */
const CREDENTIAL = "model_credential";

interface CardProps { send: (text: string) => void; canSend: boolean; addCredential: () => void }

function StarterCard({ row, send, canSend, addCredential }: { row: Starter } & CardProps) {
  if (row.kind === "system") {
    const credential = row.id === CREDENTIAL;
    const kind = t(credential ? "why.reason.paused_model_credential" : "start.system");
    return credential
      ? <ActionCard icon={TriangleAlert} tone="warn" kind={kind} text={row.title} onClick={addCredential} />
      : <ActionCard icon={TriangleAlert} tone="warn" kind={kind} text={row.title} href={`${BASE}tasks`} />;
  }
  if (row.kind === "suggestion") return <ActionCard icon={Lightbulb} tone="ok" kind={t("chat.starterSuggestion")} text={row.title} disabled={!canSend} onClick={() => send(row.title)} />;
  const state = STATE[row.state];
  const kind = row.state === "queued" && row.reason_code === "paused_model_credential" ? t("why.reason.paused_model_credential") : state ? t(state.reason) : stateLabel(row.state);
  return <ActionCard icon={state?.icon ?? Clock} tone={stateTone(row.state)} kind={kind} text={row.title} href={itemPath(row.id)} />;
}

/** One group of cards, in the server's order, under its title; with no title the list is named for screen readers. */
function Cards({ title, rows, seeAll, ...card }: { title: string | undefined; rows: readonly Starter[]; seeAll?: number | undefined } & CardProps) {
  const id = useId();
  if (rows.length === 0 && seeAll === undefined) return null;
  return (
    <div className="flex flex-col gap-2">
      {title !== undefined && (
        <div className="flex items-baseline justify-between gap-2">
          <p id={id} className={SUB_TITLE}>{title}</p>
          {seeAll !== undefined && <Link href={`${BASE}tasks`} className={cn(LINK_CLASS, "text-xs")}>{t("start.seeAll", { n: seeAll })}</Link>}
        </div>
      )}
      {rows.length > 0 && <ul {...(title === undefined ? { "aria-label": t("chat.starters") } : { "aria-labelledby": id })} className={GRID}>
        {rows.map((row) => (
          // The last of an odd number takes the whole row, so a group never ends in a hole.
          <li key={`${row.kind}:${row.id}`} className="min-w-0 sm:last:odd:col-span-2">
            <StarterCard row={row} {...card} />
          </li>
        ))}
      </ul>}
    </div>
  );
}

/** The place kept while the rows load: two titled groups of one row, what a busy factory fills, so the line above barely moves. */
function Places() {
  return [0, 1].map((group) => (
    <div key={group} className="flex flex-col gap-2">
      <span className="h-4" />
      <div className={GRID}>{[0, 1].map((i) => <ActionCardPlaceholder key={i} />)}</div>
    </div>
  ));
}

/**
 * The mark, "What should we do?" and the starter cards: what waits on the owner first, under "Needs you", then the rest.
 * With nothing to start from, or when the read fails, only the mark and the line: the message box still works.
 */
export function ChatStarters({ send, canSend }: { send: (text: string) => void; canSend: boolean }) {
  const { data, isPending } = useQuery({ queryKey: ["chat", "starters"], queryFn: () => chatStarters({}), staleTime: 30_000, retry: false });
  const rows = data?.starters ?? [];
  const needs = rows.filter(yours);
  const total = useApi<Overview>(API.overview).data?.needs_you ?? 0;
  // More wait on the owner than the cards show: the title links to the Tasks page's Needs you list.
  const seeAll = total > needs.length ? total : undefined;
  const [credentialOpen, setCredentialOpen] = useState(false);
  const card = { send, canSend, addCredential: () => setCredentialOpen(true) };
  return (
    <>
      <div className="flex flex-col items-center gap-4">
        <BrandMark className="size-12" />
        <p className="text-xl font-light text-balance">{t("chat.greeting")}</p>
      </div>
      {(isPending || rows.length > 0 || seeAll !== undefined) && (
        <div className="flex w-full flex-col gap-4 sm:gap-6">
          {isPending ? (
            <Places />
          ) : (
            <>
              <Cards title={t("start.needsYou")} rows={needs} seeAll={seeAll} {...card} />
              <Cards title={needs.length > 0 || total > 0 ? t("start.more") : undefined} rows={rows.filter((row) => !yours(row))} {...card} />
            </>
          )}
          {credentialOpen && <ModelCredentialDialog onClose={() => setCredentialOpen(false)} />}
        </div>
      )}
    </>
  );
}
