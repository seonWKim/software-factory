import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { POLL_MS } from "../api/client.js";
import { type ChatKeepGoingOutput, chatKeepGoing, chatKeepGoingEnd } from "../api/generated.js";
import { Button } from "../components/ui/button.js";
import { Notice } from "../components/ui/notice.js";
import { t } from "../i18n/index.js";
import { localClock } from "../lib/format.js";
import { OutcomeText } from "./command-box.js";

// The Keep going window on the chat page (design 09-dashboard-chat): while one runs, a status line above the
// conversation, "Keeps going until <time>", with End now (chat.keep-going.end, never held). The held card's lines for a
// start (chat-held.tsx): what runs without asking (chat.keep-going's areas, read from the features marked
// without_asking), what still asks (a fixed line) and the end time, which is never later than the cap from now.

const KEY = ["chat", "keep-going"] as const;

/** The running window and what it allows, read through chat.keep-going. */
export function useKeepGoing(): ChatKeepGoingOutput | undefined {
  return useQuery({ queryKey: KEY, queryFn: () => chatKeepGoing({}), refetchInterval: POLL_MS }).data;
}

/** A held start's card lines at `now`: its title, what runs without asking, what still asks, and its end; null hours (over the cap) is the one line why it can't start. */
export function keepGoingLines(hours: number | null, info: Pick<ChatKeepGoingOutput, "window" | "without_asking" | "max_hours">, now: number): string[] {
  if (hours === null || hours > info.max_hours) return [t("chat.keepGoing.tooLong", { hours: info.max_hours })];
  const ends = new Date(now + hours * 60 * 60_000).toISOString();
  return [
    t(info.window === null ? "chat.keepGoing.title" : "chat.keepGoing.extendTitle", { hours }),
    info.without_asking.length === 0 ? t("chat.keepGoing.runsNone") : t("chat.keepGoing.runs", { areas: info.without_asking.join(", ") }),
    t("chat.keepGoing.asks"),
    t("chat.keepGoing.ends", { time: localClock(ends) }),
  ];
}

/** The status line while a window runs, with End now; nothing when none runs. */
export function ChatKeepGoing({ token }: { token: string | undefined }) {
  const window = useKeepGoing()?.window ?? null;
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (window === null) return null;
  const end = async () => {
    if (token === undefined || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const r = await chatKeepGoingEnd(token, {});
      if (!r.ok) setFailed(true);
      await client.invalidateQueries({ queryKey: KEY });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-chat-keep-going className="pb-3">
      <Notice>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span>{t("chat.keepGoing.until", { time: localClock(window.ends_at) })}</span>
          <Button variant="secondary" data-action="keep_going_end" disabled={busy || token === undefined} onClick={() => void end()}>{t("chat.keepGoing.endNow")}</Button>
        </div>
      </Notice>
      {failed && <OutcomeText outcome={{ tone: "error", text: t("chat.keepGoing.endFailed") }} />}
    </div>
  );
}
