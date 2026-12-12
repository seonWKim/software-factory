import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { DISABLED, FOCUS } from "./control.js";

interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-pressed"> {
  /** The chosen chip of its group. */
  pressed: boolean;
  /** A small picture of the choice before its label, such as a theme's colours; hidden from screen readers. */
  preview?: ReactNode;
}

/**
 * A selectable pill (design-system/components.md "Chip"): one choice of a group that can wrap, such as the
 * Appearance card's themes. A 32px `button` with `aria-pressed`, a 1px border, `rounded-pill`; pressed it takes
 * the `surface-2` fill and a 2px `text-1` border, so the choice is told by shape as well as colour.
 */
export function Chip({ pressed, preview, className, children, ...props }: ChipProps) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      className={cn(
        "inline-flex min-h-8 items-center gap-2 rounded-pill border bg-surface px-3 text-sm text-text-1",
        pressed ? "border-text-1 bg-surface-2 ring-1 ring-text-1" : "border-border-strong enabled:hover:bg-surface-2",
        FOCUS,
        DISABLED,
        className,
      )}
      {...props}
    >
      {preview && (
        <span aria-hidden className="flex shrink-0">
          {preview}
        </span>
      )}
      {children}
    </button>
  );
}
