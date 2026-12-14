import { Check, LoaderCircle, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { HttpError } from "../../api/client.js";
import { t } from "../../i18n/index.js";
import { cn } from "../../lib/cn.js";
import { Button } from "./button.js";
import { ErrorDetails } from "./parts.js";

/** One step of an agent's work as the server words it: a plain label, its state, its time in milliseconds and, when it failed, the raw error. */
export interface AgentStepRow { id: string; label: string; state: "running" | "done" | "failed"; ms: number; error?: string | undefined }

/** Steps shown before the rest fold behind "Show N more steps". */
const SHOWN = 3;

/** A step's time as "0.8s", "12.3s", "1m 5s"; one decimal under a minute. */
export function stepTime(ms: number): string {
  if (ms < 60_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function StepRow({ step }: { step: AgentStepRow }) {
  const Icon = step.state === "failed" ? TriangleAlert : Check;
  return (
    <li data-step={step.state} className="rounded-control border border-border bg-surface-2 px-3 py-2 text-sm">
      <div className="flex min-h-6 items-center gap-2">
        <Icon aria-hidden className={cn("size-4 shrink-0", step.state === "failed" ? "text-pill-bad-fg" : "text-text-2")} />
        <p data-raw className="min-w-0 flex-1 text-text wrap-anywhere">{step.label}</p>
        {step.state === "running" ? (
          <LoaderCircle role="status" aria-label={t("chat.step.running")} className="size-4 shrink-0 text-text-2 motion-safe:animate-spin" />
        ) : (
          <span data-step-time className="shrink-0 text-xs text-text-2 tabular-nums">{stepTime(step.ms)}</span>
        )}
      </div>
      {step.state === "failed" && step.error !== undefined && step.error !== "" && (
        <div className="mt-1 text-xs text-text-2"><ErrorDetails error={new HttpError("", 500, step.error)} /></div>
      )}
    </li>
  );
}

/**
 * The steps an agent took, one bordered row each in the order given: a 16px line icon, the label, a compact time and,
 * while it runs, a spinner. The first three show; the rest fold behind a flush ghost "Show N more steps" Button. A failed
 * step's raw error sits under Details. The caller words the labels; nothing here computes.
 */
export function AgentSteps({ steps }: { steps: readonly AgentStepRow[] }) {
  const [all, setAll] = useState(false);
  if (steps.length === 0) return null;
  const hidden = all ? 0 : Math.max(0, steps.length - SHOWN);
  return (
    <div data-agent-steps className="min-w-0 space-y-2">
      <ol aria-label={t("chat.steps")} className="space-y-2">
        {steps.slice(0, steps.length - hidden).map((s) => <StepRow key={s.id} step={s} />)}
      </ol>
      {hidden > 0 && (
        <Button type="button" variant="ghost" size="sm" flush onClick={() => setAll(true)}>
          {hidden === 1 ? t("chat.stepsMoreOne") : t("chat.stepsMoreMany", { count: hidden })}
        </Button>
      )}
    </div>
  );
}
