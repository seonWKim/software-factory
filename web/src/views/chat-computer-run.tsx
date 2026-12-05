import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { type ComputerProgressOutput, computerProgress, computerScreenshot } from "../api/generated.js";
import { ImageThumb } from "../components/ui/image-thumb.js";
import { t } from "../i18n/index.js";
import { localClock } from "../lib/format.js";
import { ImageViewer, useBase64Url } from "./chat-images.js";
import { OutcomeText } from "./command-box.js";

// A confirmed desktop goal run's progress under its held write in the chat (design 09-dashboard-chat, 05-computer-use;
// owner feedback 2026-12-05): computer.progress polled every RUN_POLL_MS while the run is waiting or running, and not
// once it ended. Each step that ran is one line in plain words, appended as it happens; the latest saved screenshot is
// a small thumbnail that opens larger on click (computer.screenshot, read once per screenshot); an end line says
// "Done: …" or "Stopped: …". No id is shown.

/** How often the chat rereads a run that has not ended. */
export const RUN_POLL_MS = 2000;

type Progress = ComputerProgressOutput;
const ENDED: readonly Progress["status"][] = ["done", "failed", "cancelled"];
const ended = (p: Progress | undefined): boolean => p !== undefined && ENDED.includes(p.status);

/** The latest screenshot the run saved: the end's once it ended with one, else the newest step's; null when none. */
function latestShot(p: Progress): { step?: number } | null {
  if (ended(p) && p.end_screenshot) return {};
  const step = [...p.steps].reverse().find((s) => s.screenshot);
  return step ? { step: step.step } : null;
}

function Screenshot({ held_id, at }: { held_id: string; at: { step?: number } }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ["computer", "screenshot", held_id, at.step ?? "end"], queryFn: () => computerScreenshot({ held_id, ...at }), staleTime: Infinity });
  const url = useBase64Url(q.data?.image, "image/png");
  const name = t("chat.run.screenshot");
  return (
    <>
      <ImageThumb src={url} name={name} state={url ? "ready" : q.isError ? "error" : "reading"} onOpen={() => setOpen(true)} openLabel={t("chat.run.screenshotOpen")} busyLabel={t("chat.run.screenshotReading")} />
      {open && url && <ImageViewer image={{ name, url }} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The progress of the desktop run of held write `held_id`, polled until it ends. */
export function DesktopRunProgress({ held_id }: { held_id: string }) {
  const q = useQuery({
    queryKey: ["computer", "progress", held_id],
    queryFn: () => computerProgress({ held_id }),
    refetchInterval: (query) => (ended(query.state.data) ? false : RUN_POLL_MS),
    refetchIntervalInBackground: false,
  });
  const p = q.data;
  if (!p) return null;
  const shot = latestShot(p);
  return (
    <div data-computer-run={p.status} className="min-w-0 space-y-2">
      {p.steps.length > 0 && (
        <ol aria-label={t("chat.run.steps")} aria-live="polite" className="space-y-1">
          {p.steps.map((s) => (
            <li key={s.step} className="flex min-w-0 gap-2 text-xs">
              <time dateTime={s.at} className="shrink-0 tabular-nums text-text-3">{localClock(s.at)}</time>
              <span data-raw className="min-w-0 text-text-1 wrap-anywhere">{s.words}</span>
            </li>
          ))}
        </ol>
      )}
      {shot && <Screenshot key={shot.step ?? "end"} held_id={held_id} at={shot} />}
      {p.status === "waiting" && <OutcomeText outcome={{ tone: "status", text: t("chat.run.waiting") }} />}
      {p.status === "running" && <OutcomeText outcome={{ tone: "status", text: t("chat.run.running") }} />}
      {p.status === "done" && <OutcomeText outcome={{ tone: "status", text: t("chat.run.done", { result: p.result ?? "" }) }} />}
      {(p.status === "failed" || p.status === "cancelled") && <OutcomeText outcome={{ tone: "error", text: t("chat.run.stopped", { result: p.result ?? "" }) }} />}
    </div>
  );
}
