import { cn } from "../../lib/cn.js";
import { Button } from "./button.js";
import { FOCUS } from "./control.js";
import { Tooltip } from "./menu.js";

/**
 * One point of a Chart: `value` sets its bar's height, `caption` is its short label on the axis (`captionTitle` the
 * full text for an axis end's title, when the short label hides it), `text` says it in words.
 */
export interface ChartPoint {
  key: string;
  value: number;
  caption: string;
  captionTitle?: string;
  text: string;
}

const HEIGHT = { sm: "h-16", md: "h-24" } as const;

/**
 * A small bar chart from plain elements on token colours (design-system/components.md, Chart): one bar per point, a
 * bar's height its `value` over `max` (default: the largest value), the first and last captions under it. Every point
 * is also text, in a list named `label`: the point's `text` shows in the shared Tooltip on hover and on keyboard focus
 * (each bar is a tab stop) and is read by screen readers. With `onSelect` each bar is a Button that picks its point
 * (`aria-pressed`), and the other bars fade while one is `selected`. No points: nothing drawn.
 */
export function Chart({ label, points, max, height = "md", selected, onSelect }: {
  label: string;
  points: readonly ChartPoint[];
  max?: number;
  height?: keyof typeof HEIGHT;
  selected?: string | undefined;
  onSelect?(key: string): void;
}) {
  if (points.length === 0) return null;
  const top = max ?? Math.max(...points.map((p) => p.value), 0);
  const pct = (n: number): string => `${top <= 0 ? 0 : Math.min(100, Math.max(0, (n / top) * 100))}%`;
  const first = points[0]!;
  const last = points.at(-1)!;
  return (
    <div data-chart={label} className="min-w-0">
      <ol aria-label={label} className={cn("flex items-end gap-px", HEIGHT[height])}>
        {points.map((p, i) => {
          const bar = <span aria-hidden className={cn("block w-full rounded-t-control bg-accent", selected !== undefined && selected !== p.key && "opacity-40")} style={{ height: pct(p.value) }} />;
          return (
            <li key={p.key} className="relative flex h-full min-w-0 flex-1 items-end">
              <Tooltip text={p.text} align={i < points.length / 2 ? "start" : "end"} className="h-full w-full">
                {onSelect ? (
                  <Button data-chart-bar variant="ghost" size="sm" aria-pressed={selected === p.key} onClick={() => onSelect(p.key)} className="h-full w-full items-end! px-0!">
                    <span className="sr-only">{p.text}</span>
                    {bar}
                  </Button>
                ) : (
                  <span data-chart-bar tabIndex={0} className={cn("flex h-full w-full items-end rounded-control", FOCUS)}>
                    <span className="sr-only">{p.text}</span>
                    {bar}
                  </span>
                )}
              </Tooltip>
            </li>
          );
        })}
      </ol>
      <div aria-hidden className="mt-1 flex justify-between gap-2 text-xs text-text-2 tabular-nums">
        <span title={first.captionTitle}>{first.caption}</span>
        <span title={last.captionTitle}>{last.caption}</span>
      </div>
    </div>
  );
}
