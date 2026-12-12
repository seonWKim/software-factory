import { type ComponentProps, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../i18n/index.js";
import { cn } from "../../lib/cn.js";
import { Button } from "./button.js";

/**
 * Long row text (design-system/components.md, Clamp; decision rule 7 in patterns.md): a paragraph clamped to 2 lines
 * with `line-clamp-2`, and a small ghost "Show more" / "Show less" Button under it only when the text is really cut
 * off. The button opens the full text in place (`aria-expanded`). Extra props (`data-*`, `className` for the text
 * style) go to the paragraph.
 */
export function Clamp({ className, children, ...rest }: ComponentProps<"p">) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const measure = () => {
      if (!open) setCut(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, children]);
  return (
    <div className="flex min-w-0 flex-col items-start">
      <p ref={ref} {...rest} className={cn("max-w-full text-pretty wrap-anywhere", !open && "line-clamp-2", className)}>{children}</p>
      {(cut || open) && (
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)} flush>
          {t(open ? "clamp.less" : "clamp.more")}
        </Button>
      )}
    </div>
  );
}

/** Draws in `el` as much of `text` as its two lines hold: all of it, else its first whole words and an ellipsis. */
function drawWords(el: HTMLElement, text: string): void {
  const fits = (shown: string) => {
    el.textContent = shown;
    return el.scrollHeight <= el.clientHeight + 1;
  };
  if (fits(text)) return;
  const cuts = [...text.matchAll(/\S+/g)].map((w) => `${text.slice(0, w.index)}${w[0].replace(/[.,;:]+$/, "")}…`);
  let [most, over] = [0, cuts.length];
  while (over - most > 1) {
    const mid = (most + over) >> 1;
    if (fits(cuts[mid]!)) most = mid;
    else over = mid;
  }
  el.textContent = cuts[most]!;
}

/**
 * The text of a row that opens its item (design-system/components.md, CutText): two lines at most, cut after a whole
 * word and with no control, because the row's link shows the rest. `title` is the full text unless given; a link around it
 * names itself with the full text (`aria-label`). Text that has nowhere else to be read is a Clamp.
 */
export function CutText({ text, title = text, className }: { text: string; title?: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    let width = -1;
    // React draws the full text (its one text node) and sets it again when `text` changes; each new width cuts it here.
    const fit = () => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      drawWords(el, text);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);
  return <span ref={ref} title={title} className={cn("line-clamp-2 text-pretty wrap-anywhere", className)}>{text}</span>;
}
