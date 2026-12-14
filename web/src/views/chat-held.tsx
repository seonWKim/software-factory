import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { POLL_MS } from "../api/client.js";
import { chatHeld, chatHeldResult } from "../api/generated.js";
import { plainRefusal } from "../api/item-commands.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { Clamp } from "../components/ui/clamp.js";
import { CHAT_BLOCK } from "../components/ui/parts.js";
import { cn } from "../lib/cn.js";
import { type MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { DesktopRunProgress } from "./chat-computer-run.js";
import { keepGoingLines, useKeepGoing } from "./chat-keep-going.js";
import { OutcomeText } from "./command-box.js";

// The writes a chat turn held for the owner's Confirm (design 09-dashboard-chat): chat.send's held, drawn under the
// reply as Cancel and Confirm. Each answers through chat.held: Confirm stores the held write's confirm (the controller
// runs it on its next poll), Cancel marks it refused and nothing runs. A confirmed write is then read for a while
// (chat.held-result): one the factory refused says so with the reason, never only "Confirmed". The held write's id is never shown. A confirmed
// desktop goal (computer_goal) then shows its run's progress live under the box (chat-computer-run.tsx). A held
// chat.keep-going.start (keep_going) says what runs without asking, what still asks and its end, with Start, or Extend
// while a window runs; a start over the cap shows why it can't start and only Cancel.

/** A held write under a reply: its id (data only), the chat tool that held it, what it holds (its title, and the body under it) and, once answered, how. */
export interface HeldWrite { id: string; tool: string; summary?: string; body?: string; keep_going?: { hours: number | null }; state?: "confirmed" | "cancelled" | "answered" }

/** What each chat write holds, in the owner's words; another tool's write reads as the general line. */
const WHAT: Readonly<Record<string, MessageKey>> = {
  computer_goal: "chat.held.computer_goal",
  add_task: "chat.held.add_task",
  build_change: "chat.held.build_change",
  plugins_import: "chat.held.plugins_import",
};

const DONE: Readonly<Record<NonNullable<HeldWrite["state"]>, MessageKey>> = {
  confirmed: "chat.held.confirmed",
  cancelled: "chat.held.cancelled",
  answered: "chat.held.answered",
};

/** Cancel and Confirm for each held write; `onAnswered` keeps the answer on the reply, so it stays after a visit to another page. */
export function ChatHeld({ held, token, onAnswered }: { held: readonly HeldWrite[]; token: string | undefined; onAnswered: (id: string, state: NonNullable<HeldWrite["state"]>) => void }) {
  return (
    <ul data-chat-held className="mt-3 space-y-3">
      {held.map((h) => (h.keep_going ? <KeepGoingRow key={h.id} h={h} hours={h.keep_going.hours} token={token} onAnswered={onAnswered} /> : <HeldRow key={h.id} h={h} token={token} onAnswered={onAnswered} />))}
    </ul>
  );
}

/** How long a confirmed write is read for a refusal: the controller takes it on one of its next passes. */
const REFUSAL_WAIT_MS = 60_000;

/** How a confirmed write stands: the refusal when the factory did not run it, else the confirmation `text`. */
function Confirmed({ id, text }: { id: string; text: string }) {
  const [until] = useState(() => Date.now() + REFUSAL_WAIT_MS);
  const r = useQuery({
    queryKey: ["chat", "held", id], queryFn: () => chatHeldResult({ id }), retry: false,
    refetchInterval: (q) => (q.state.data?.state === "refused" || Date.now() > until ? false : POLL_MS),
  }).data;
  if (r?.state !== "refused") return <OutcomeText outcome={{ tone: "status", text }} />;
  return <OutcomeText outcome={{ tone: "error", text: r.reason ? t("chat.held.refusedWhy", { reason: plainRefusal(r.reason) }) : t("chat.held.refused") }} />;
}

type RowProps = { h: HeldWrite; token: string | undefined; onAnswered: (id: string, state: NonNullable<HeldWrite["state"]>) => void };

/** A held Keep going start: its lines (keepGoingLines, read at first draw) and Start, or Extend while a window runs; none over the cap. */
function KeepGoingRow({ hours, ...props }: RowProps & { hours: number | null }) {
  const keep = useKeepGoing();
  const [now] = useState(() => Date.now());
  const lines = keep === undefined ? undefined : keepGoingLines(hours, keep, now);
  const words = lines && <div data-held-keep-going className="space-y-1 text-sm text-text-1 text-pretty">{lines.map((line) => <p key={line}>{line}</p>)}</div>;
  // Start is offered only once the lines are read and the hours are within the cap.
  const confirm = lines !== undefined && lines.length > 1 ? (keep?.window ? "chat.keepGoing.extend" : "chat.keepGoing.start") : null;
  return <HeldRow {...props} words={words} confirm={confirm} confirmed={t("chat.keepGoing.started")} />;
}

/** One held write; `words`, `confirm` (null: no confirm button) and `confirmed` replace the general ones (a Keep going start). */
function HeldRow({ h, token, onAnswered, words, confirm, confirmed }: RowProps & { words?: ReactNode; confirm?: MessageKey | null; confirmed?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = async (answer: "confirm" | "cancel") => {
    if (token === undefined || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await chatHeld(token, { id: h.id, answer });
      if (r.ok) onAnswered(h.id, r.value.state);
      else if (r.status === 409) onAnswered(h.id, "answered");
      else setError(t("chat.held.failed"));
    } catch {
      setError(t("chat.held.failed"));
    } finally {
      setBusy(false);
    }
  };
  const summary = h.summary === undefined || h.summary === "" ? undefined : h.summary;
  const what = WHAT[h.tool];
  const confirmLabel = confirm === undefined ? (h.tool === "build_change" ? "chat.held.build" : "chat.held.confirm") : confirm;
  return (
    <li className={cn(CHAT_BLOCK, "min-w-0 space-y-3 p-4")}>
      {words ?? <p className="text-sm text-text-1 text-pretty">{summary !== undefined && what !== undefined ? t(what, { summary }) : t("chat.held.write")}</p>}
      {/* What the owner decides on, as plain text: the words are the model's, so no markup of theirs is drawn. */}
      {h.body && <Clamp data-held-body data-raw className="whitespace-pre-wrap text-sm text-text-2">{h.body}</Clamp>}
      {h.state ? (
        <>
          {h.state === "confirmed"
            ? <Confirmed id={h.id} text={confirmed !== undefined ? confirmed : summary !== undefined && h.tool === "add_task" ? t("chat.held.added", { summary }) : summary !== undefined && h.tool === "build_change" ? t("chat.held.building", { summary }) : t(DONE.confirmed)} />
            : <OutcomeText outcome={{ tone: "status", text: t(DONE[h.state]) }} />}
          {h.tool === "computer_goal" && h.state !== "cancelled" && <DesktopRunProgress held_id={h.id} />}
        </>
      ) : (
        <>
          <ButtonRow>
            <Button variant="secondary" data-action="held_cancel" disabled={busy || token === undefined} onClick={() => void answer("cancel")}>{t("common.cancel")}</Button>
            {confirmLabel !== null && <Button variant="primary" data-action="held_confirm" disabled={busy || token === undefined} onClick={() => void answer("confirm")}>{t(confirmLabel)}</Button>}
          </ButtonRow>
          {error !== null && <OutcomeText outcome={{ tone: "error", text: error }} />}
        </>
      )}
    </li>
  );
}
