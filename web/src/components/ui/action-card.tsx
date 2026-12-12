import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Tone } from "../../../../src/shared/states.js";
import { cn } from "../../lib/cn.js";
import { Link } from "../../nav.js";
import { TONE_CLASS } from "./badge.js";
import { FOCUS } from "./control.js";

// One thing to start from, as a small card that is itself the link or the button (design-system/components.md
// "ActionCard"): a tinted icon square and one line of text.

const CARD = cn(
  "flex w-full min-w-0 items-center gap-3 rounded-box border border-border bg-surface p-2 text-left text-sm text-text-1 sm:p-3",
  "hover:border-border-strong hover:bg-surface-2 motion-safe:transition-colors motion-safe:duration-press motion-safe:ease-out",
  FOCUS,
);

interface ActionCardProps {
  icon: LucideIcon;
  /** The icon square's tint: a state's tone, from the one state table. */
  tone: Tone;
  /** The state or kind in words: in the accessible name and the tooltip, as colour alone tells nothing. */
  kind: string;
  /** The one line; cut with an ellipsis, whole in the tooltip. */
  text: string;
  /** Opens this page; else `onClick` runs. */
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
}

export function ActionCard({ icon: Icon, tone, kind, text, href, onClick, disabled }: ActionCardProps) {
  const title = `${kind}: ${text}`;
  const body: ReactNode = (
    <>
      <span aria-hidden className={cn("flex size-8 shrink-0 items-center justify-center rounded-control", TONE_CLASS[tone])}>
        <Icon className="size-4" />
      </span>
      <span data-raw className="min-w-0 flex-1 truncate">{text}</span>
    </>
  );
  if (href !== undefined) return <Link href={href} title={title} aria-label={title} data-action-card className={CARD}>{body}</Link>;
  return <button type="button" title={title} aria-label={title} data-action-card disabled={disabled} onClick={onClick} className={cn(CARD, "disabled:pointer-events-none disabled:opacity-50")}>{body}</button>;
}

/** An ActionCard's place while its data loads: the same box, empty, so nothing below it moves when the card lands. */
export function ActionCardPlaceholder() {
  return (
    <div aria-hidden data-action-card-place className="flex items-center gap-3 rounded-box border border-border p-2 sm:p-3">
      <span className="size-8 shrink-0 rounded-control bg-surface-2" />
      <span className="h-3 w-1/2 rounded-control bg-surface-2" />
    </div>
  );
}
