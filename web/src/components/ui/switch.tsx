import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

// shadcn/ui's Switch as a plain file (design §9): a button with role=switch and aria-checked, no Radix and no
// new dependency. The thumb moves with a class, never an inline style (the app's CSP has no unsafe-inline).

interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange" | "role"> {
  checked: boolean;
  onCheckedChange(next: boolean): void;
  /** Shows the value but ignores clicks: keeps the on or off colour and the focus, sets `aria-readonly`. */
  readOnly?: boolean;
}

export function Switch({ checked, onCheckedChange, className, disabled, readOnly, ...props }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-readonly={readOnly || undefined}
      disabled={disabled}
      onClick={() => !readOnly && onCheckedChange(!checked)}
      className={cn(
        // The button is 24px tall (the small-target rule); the drawn track inside it stays 20 by 36px.
        "inline-flex h-6 w-9 shrink-0 items-center rounded-pill",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        // Faded only while busy: a read-only switch keeps its on or off colour.
        (!readOnly || disabled) && "disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden
        className={cn(
          "inline-flex h-5 w-9 items-center rounded-pill border border-transparent motion-safe:transition-colors",
          checked ? "bg-text-1" : "bg-border-strong",
        )}
      >
        <span
          className={cn(
            "block size-4 rounded-pill bg-surface shadow motion-safe:transition-transform motion-safe:duration-small motion-safe:ease-move",
            checked ? "translate-x-4" : "translate-x-0",
          )}
        />
      </span>
    </button>
  );
}
