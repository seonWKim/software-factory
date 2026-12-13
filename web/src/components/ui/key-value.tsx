import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { CODE_BLOCK } from "./parts.js";

// A label → value list (dl) and a scrollable code block. Colours come from the text and surface tokens.

export type KeyValueItem = {
  key: string;
  term: ReactNode;
  value: ReactNode;
  /** The term is a code identifier (a settings key): shown in monospace. */
  code?: boolean;
  /** Extra attributes for the dd, such as `data-old-value`. */
  valueProps?: Record<`data-${string}`, boolean | string>;
};

/**
 * Two pairs on a row, one when the list is too narrow for two of 7rem: each column is at least half the list less half
 * the gap, so a third never fits.
 */
const PAIR_GRID = "grid grid-cols-[repeat(auto-fill,minmax(max(7rem,calc(50%_-_0.5rem)),1fr))] gap-x-4 gap-y-3";

/**
 * A dl of dt/dd pairs in two columns (`stacked`: term above value). Values are plain text unless the caller makes them
 * code. `columns={2}` is a grid of pairs instead, each its term above its value on one line each, so the rows of two
 * lists side by side stay level whatever their values; a cut text is whole in its tooltip.
 */
export function KeyValue({ items, stacked = false, columns, className, ...rest }: { items: KeyValueItem[]; stacked?: boolean; columns?: 2; className?: string } & Record<`data-${string}`, boolean | string>) {
  return (
    <dl {...rest} className={cn("text-xs", columns ? PAIR_GRID : stacked ? "flex flex-col gap-1" : "grid grid-cols-[auto_minmax(10ch,1fr)] gap-x-3 gap-y-1", className)}>
      {items.map((item, i) => (
        <KeyValueRow key={item.key} item={item} first={i === 0} stacked={stacked} columns={columns} />
      ))}
    </dl>
  );
}

function KeyValueRow({ item, first, stacked, columns }: { item: KeyValueItem; first: boolean; stacked: boolean; columns: 2 | undefined }) {
  if (columns) {
    return (
      <div className="min-w-0">
        <dt className={cn("truncate text-text-2", item.code && "font-mono")}>{item.term}</dt>
        <dd title={typeof item.value === "string" ? item.value : undefined} {...item.valueProps} className="h-5 truncate leading-5">
          {item.value}
        </dd>
      </div>
    );
  }
  return (
    <>
      <dt className={cn("text-text-2", item.code && "font-mono", stacked && !first && "mt-2")}>{item.term}</dt>
      <dd {...item.valueProps} className="min-w-0 wrap-anywhere">
        {item.value}
      </dd>
    </>
  );
}

/** A code value (pretty JSON, a command): monospace, wraps, scrolls past a fixed height. */
export function ValueBlock({ children }: { children: ReactNode }) {
  return <pre className={cn(CODE_BLOCK, "max-h-48 overflow-auto p-2 break-all whitespace-pre-wrap")}>{children}</pre>;
}
