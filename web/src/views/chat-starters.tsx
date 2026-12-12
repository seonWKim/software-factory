import { useQuery } from "@tanstack/react-query";
import { Clock, GitMerge, Hourglass, Lightbulb, ListChecks, type LucideIcon, MessageCircleQuestion, Play, TriangleAlert } from "lucide-react";
import { stateLabel, stateTone } from "../../../src/shared/states.js";
import { type ChatStartersOutput, chatStarters } from "../api/generated.js";
import { ActionCard, ActionCardPlaceholder } from "../components/ui/action-card.js";
import { BrandMark } from "../components/ui/brand.js";
import { t } from "../i18n/index.js";
import { itemPath } from "../pages.js";

// The empty chat's start screen (design 09-dashboard-chat): the mark, one line and the cards of chat.starters. The
// server picks and orders the rows; this file only draws them.

type Starter = ChatStartersOutput["starters"][number];

/** An item state's icon; any other state is work that waits its turn. */
const STATE_ICON: Readonly<Record<string, LucideIcon>> = {
  ready_to_merge: GitMerge, needs_approval: ListChecks, needs_you: MessageCircleQuestion, needs_triage: MessageCircleQuestion,
  failed: TriangleAlert, stuck: TriangleAlert, running: Play, held: Hourglass, blocked_by_task: Hourglass,
};

/** The places kept while the rows load: the fewest a busy factory fills, so the line above does not jump. */
const PLACES = 4;

function StarterCard({ row, send, canSend }: { row: Starter; send: (text: string) => void; canSend: boolean }) {
  if (row.kind === "suggestion") return <ActionCard icon={Lightbulb} tone="ok" kind={t("chat.starterSuggestion")} text={row.title} disabled={!canSend} onClick={() => send(row.title)} />;
  return <ActionCard icon={STATE_ICON[row.state] ?? Clock} tone={stateTone(row.state)} kind={stateLabel(row.state)} text={row.title} href={itemPath(row.id)} />;
}

/** The mark, "What should we do?" and the starter cards. With nothing to start from, or when the read fails, only the mark and the line: the message box still works. */
export function ChatStarters({ send, canSend }: { send: (text: string) => void; canSend: boolean }) {
  const { data, isPending } = useQuery({ queryKey: ["chat", "starters"], queryFn: () => chatStarters({}), staleTime: 30_000, retry: false });
  const rows = data?.starters ?? [];
  return (
    <>
      <div className="flex flex-col items-center gap-4">
        <BrandMark className="size-12" />
        <p className="text-xl font-light text-balance">{t("chat.greeting")}</p>
      </div>
      {isPending ? (
        <div className="grid w-full gap-2 sm:grid-cols-2 sm:gap-3">{Array.from({ length: PLACES }, (_, i) => <ActionCardPlaceholder key={i} />)}</div>
      ) : (
        rows.length > 0 && (
          <ul aria-label={t("chat.starters")} className="grid w-full gap-2 sm:grid-cols-2 sm:gap-3">
            {rows.map((row) => (
              <li key={`${row.kind}:${row.id}`} className="min-w-0">
                <StarterCard row={row} send={send} canSend={canSend} />
              </li>
            ))}
          </ul>
        )
      )}
    </>
  );
}
