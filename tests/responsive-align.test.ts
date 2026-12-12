// The alignment rules of `npm run check:responsive` (scripts/responsive/rules.mjs): row-align (a control or badge off its
// row's first text line by more than 2.5px), row-end-align (a card's rows end on different edges) and toolbar-height (a
// toolbar's controls not one height), the
// [data-align-skip] opt-out and LIMITS.warnOnly. Run against a stand-in document of boxes, no browser.
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
type Failure = { rule: string; detail: string; warn?: boolean };
type Limits = Record<string, unknown> & { warnOnly: string[] };
const { checkLayout, LIMITS } = (await import(pathToFileURL(join(ROOT, "scripts", "responsive", "rules.mjs")).href)) as {
  checkLayout: (limits: unknown) => { failures: Failure[] };
  LIMITS: Limits;
};

/** What a stand-in is, for `matches` and `closest`: a row, an aligned control or badge, a toolbar, a radiogroup, an open menu or popover; a card, a row's main button and its time. */
type Kind = "card" | "main" | "time" | "title" | "row" | "aligned" | "toolbar" | "radiogroup" | "overlay" | "plain";
/** Which kind a selector of rules.mjs asks for, by a token only that selector has. */
const kindOf = (sel: string): Kind | null =>
  sel === "section" ? "card" : sel === "[data-row-title]" ? "title" : sel.startsWith("[data-row-action]") ? "main" : sel.startsWith("[data-row-end]") ? "time" : sel.includes("tbody > tr") || sel === "[data-item-row], [data-list-row]" ? "row" : sel.includes("[data-level]") ? "aligned" : sel.includes("[data-toolbar]") ? "toolbar" : sel === "[role=radiogroup]" ? "radiogroup" : sel.includes("[data-popover]") ? "overlay" : null;

interface Node {
  kind: Kind;
  tag: string;
  top: number;
  height: number;
  right: number;
  attrs: Record<string, string>;
  parent: Node | null;
  kids: Node[];
  /** The element's own text node's first line box, [top, height], when it has text; a third number is its line count (default 1). */
  text?: [number, number] | [number, number, number];
}

function box(kind: Kind, tag: string, top: number, height: number, opts: { right?: number; attrs?: Record<string, string>; text?: [number, number] | [number, number, number]; kids?: Node[] } = {}): Node {
  const n: Node = { kind, tag, top, height, right: opts.right ?? 100, attrs: opts.attrs ?? {}, parent: null, kids: opts.kids ?? [], ...(opts.text ? { text: opts.text } : {}) };
  for (const k of n.kids) k.parent = n;
  return n;
}

const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];

/** The DOM face of a stand-in: what checkLayout reads of an element. */
const elements = new Map<Node, Record<string, unknown>>();
function el(n: Node): Record<string, unknown> {
  let e = elements.get(n);
  if (e) return e;
  e = {
    nodeType: 1,
    tagName: n.tag.toUpperCase(),
    id: "",
    classList: [],
    childNodes: [],
    get children() {
      return n.kids.map(el);
    },
    get parentElement() {
      return n.parent ? el(n.parent) : null;
    },
    getAttribute: (a: string) => n.attrs[a] ?? (a === "role" && n.kind === "radiogroup" ? "radiogroup" : null),
    setAttribute() {},
    matches: (sel: string) => kindOf(sel) === n.kind,
    closest(sel: string) {
      const want = kindOf(sel);
      for (let p: Node | null = n; p; p = p.parent) if (want !== null && p.kind === want) return el(p);
      return null;
    },
    contains: (o: Record<string, unknown>) => all(n).some((x) => el(x) === o),
    querySelectorAll(sel: string) {
      const want = kindOf(sel);
      // A toolbar's control query asks for buttons, inputs and radiogroups: every aligned or radiogroup box below it.
      if (sel.startsWith("button, input:not([type=hidden], [type=checkbox]")) return all(n).slice(1).filter((x) => x.kind === "aligned" || x.kind === "radiogroup").map(el);
      return want === null ? [] : all(n).slice(1).filter((x) => x.kind === want).map(el);
    },
    getBoundingClientRect: () => ({ left: 0, right: n.right, width: 100, top: n.top, bottom: n.top + n.height, height: n.height }),
    get texts() {
      return all(n).filter((x) => x.text).map((x) => ({ textContent: "text", parentElement: el(x), rects: Array.from({ length: x.text![2] ?? 1 }, (_, i) => ({ top: x.text![0] + i * x.text![1], bottom: x.text![0] + (i + 1) * x.text![1], width: 40, height: x.text![1] })) }));
    },
  };
  elements.set(n, e);
  return e;
}

/** A page whose body holds `roots` (rows, toolbars). */
function pageOf(roots: Node[]) {
  elements.clear();
  const nodes = roots.flatMap(all);
  vi.stubGlobal("window", { innerHeight: 844 });
  vi.stubGlobal("getComputedStyle", () => ({ overflowX: "visible", overflowY: "visible", display: "block", visibility: "visible", opacity: "1", position: "static", clip: "auto", fontSize: "13px", lineHeight: "18px", font: "13px sans-serif", paddingLeft: "0", paddingRight: "0", borderLeftWidth: "0", borderRightWidth: "0", maxWidth: "none", getPropertyValue: () => "" }));
  vi.stubGlobal("CSS", { escape: (v: string) => v });
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal("document", {
    documentElement: { clientWidth: 1280, scrollWidth: 1280, setAttribute() {}, getAttribute: () => null, parentElement: null, nodeType: 1, tagName: "HTML", classList: [] },
    body: {
      setAttribute() {},
      querySelectorAll(sel: string) {
        const want = kindOf(sel);
        return want === null ? [] : nodes.filter((x) => x.kind === want).map(el);
      },
    },
    querySelector: () => null,
    createTreeWalker(root: { texts?: unknown[] }) {
      const list = [...(root.texts ?? [])];
      return { nextNode: () => list.shift() ?? null };
    },
    createRange() {
      let rects: unknown[] = [];
      return { selectNodeContents: (t: { rects: unknown[] }) => (rects = t.rects), getClientRects: () => rects };
    },
    createElement: () => ({ getContext: () => ({ font: "", measureText: () => ({ width: 8 }) }) }),
  });
}

afterEach(() => vi.unstubAllGlobals());

const found = (rule: string, limits: unknown = LIMITS) => checkLayout(limits).failures.filter((f) => f.rule === rule);

describe("check:responsive row-align", () => {
  // A 41px table row (8px cell padding): its text's 18px first line at y 8 to 26, centre 17.
  const row = (...controls: Node[]) => box("row", "tr", 0, 41, { kids: [box("plain", "td", 0, 41, { text: [8, 18] }), ...controls] });

  it("fails a 32px ⋯ button at the cell's top padding (centre 24, 7px under the text line's 17)", () => {
    pageOf([row(box("aligned", "button", 8, 32))]);
    const f = found("row-align");
    expect(f).toHaveLength(1);
    expect(f[0]!.detail).toContain("+7px");
  });

  it("fails a 28px button 5px low, and a badge 4px high", () => {
    pageOf([row(box("aligned", "button", 8, 28), box("aligned", "span", 4, 18, { attrs: { "data-level": "ok" } }))]);
    expect(found("row-align").map((f) => f.detail.split(" ")[1])).toEqual(["+5px", "-4px"]);
  });

  it("passes a button, a switch and a badge centred on the text line, and one within 2.5px", () => {
    pageOf([row(box("aligned", "button", 1, 32), box("aligned", "button", 5, 24), box("aligned", "span", 8, 18, { attrs: { "data-level": "ok" } }), box("aligned", "a", 10, 18))]);
    expect(found("row-align")).toEqual([]);
  });

  it("fails a 24px link with its text at the top of its box, 3px low, so the Mac fails what CI's Linux fonts measure as 3.5px", () => {
    pageOf([row(box("aligned", "a", 8, 24, { text: [8, 18] }))]);
    expect(found("row-align").map((f) => f.detail.split(" ")[1])).toEqual(["+3px"]);
  });

  it("measures a link whose text wraps onto two lines by its first line (Health > Cost's title at 1440 in CI, 36px tall)", () => {
    pageOf([row(box("aligned", "a", 8, 36, { text: [8, 18, 2] }))]);
    expect(found("row-align")).toEqual([]);
    // Its first line 6px under the row's text line still fails.
    pageOf([row(box("aligned", "a", 14, 36, { text: [14, 18, 2] }))]);
    expect(found("row-align").map((f) => f.detail.split(" ")[1])).toEqual(["+6px"]);
  });

  it("measures from the row's title when it has one: a linked title 14px over the button fails, the reason under it is not the line", () => {
    const needs = (top: number) => box("row", "li", 0, 80, { kids: [box("title", "a", 18, 20, { text: [18, 20] }), box("plain", "p", 40, 20, { text: [40, 20] }), box("aligned", "button", top, 32)] });
    pageOf([needs(12)]);
    expect(found("row-align")).toEqual([]);
    pageOf([needs(26)]);
    expect(found("row-align").map((f) => f.detail.split(" ")[1])).toEqual(["+14px"]);
  });

  it("does not compare a control on a later line of the row (its details line)", () => {
    pageOf([box("row", "li", 0, 60, { attrs: { "data-list-row": "" }, kids: [box("plain", "p", 0, 20, { text: [0, 20] }), box("aligned", "button", 30, 28)] })]);
    expect(found("row-align")).toEqual([]);
  });

  it("skips a control marked data-align-skip, or inside a box marked so", () => {
    pageOf([row(box("aligned", "button", 8, 32, { attrs: { "data-align-skip": "" } }), box("plain", "div", 0, 41, { attrs: { "data-align-skip": "" }, kids: [box("aligned", "button", 8, 28)] }))]);
    expect(found("row-align")).toEqual([]);
  });

  it("does not judge an open menu's items inside a row, but still a misaligned control in that row", () => {
    // A ⋯ menu opened in a table card: its list is `fixed` over the row but stays the row's DOM descendant. Its 28px
    // items (one 13px above the line's centre, one 16px below, as CI's Schedules card at 390 had) and its group label
    // are an overlay, not row content.
    const menu = box("overlay", "ul", -14, 70, {
      attrs: { role: "menu" },
      kids: [box("plain", "li", -14, 4, { text: [-14, 4] }), box("aligned", "button", -10, 28), box("aligned", "button", 19, 28)],
    });
    pageOf([row(box("aligned", "button", 1, 32), menu)]);
    expect(found("row-align")).toEqual([]);
    pageOf([row(box("aligned", "button", 8, 32), box("overlay", "ul", 15, 70, { attrs: { role: "menu" }, kids: [box("aligned", "button", 19, 28)] }))]);
    expect(found("row-align").map((f) => f.detail.split(" ")[1])).toEqual(["+7px"]);
  });

  it("leaves a nested row's controls to the nested row", () => {
    const inner = box("row", "li", 30, 41, { kids: [box("plain", "p", 38, 18, { text: [38, 18] }), box("aligned", "button", 31, 32)] });
    pageOf([box("row", "li", 0, 80, { kids: [box("plain", "p", 0, 18, { text: [0, 18] }), inner] })]);
    expect(found("row-align")).toEqual([]);
  });

  it("is a failure, and only a warning while LIMITS.warnOnly names it", () => {
    pageOf([row(box("aligned", "button", 8, 32))]);
    expect(found("row-align")[0]!.warn).toBeUndefined();
    expect(found("row-align", { ...LIMITS, warnOnly: ["row-align"] })[0]!.warn).toBe(true);
  });
});

describe("check:responsive row-end-align", () => {
  type End = { button?: [right: number, height: number]; time?: number; nested?: Node[] };
  const row = ({ button, time, nested = [] }: End) =>
    box("row", "li", 0, 56, { kids: [...(time === undefined ? [] : [box("time", "span", 20, 16, { right: time })]), ...(button ? [box("main", "button", 14, button[1], { right: button[0] })] : []), ...nested] });
  const card = (...rows: End[]) => box("card", "section", 0, 400, { kids: rows.map(row) });
  const details = () => found("row-end-align").map((f) => f.detail);

  it("fails the owner's rows: Reconnect 44px right of Show, Open and Dismiss, and 32px tall beside 28px", () => {
    pageOf([card({ button: [986, 28] }, { button: [986, 28] }, { button: [1030, 32] }, { button: [986, 28] })]);
    expect(details()).toEqual(["button's right edge +44px from the card's other buttons (986px)", "button's height +4px from the card's other buttons (28px)"]);
  });

  it("fails a time pushed off the others' edge by its row's menu", () => {
    pageOf([card({ time: 880 }, { time: 844 }, { time: 880 })]);
    expect(details()).toEqual(["time's right edge -36px from the card's other times (880px)"]);
  });

  it("passes rows on one edge, within 1px, also when a row has no button, holds nested rows or a text link (under a Button's height)", () => {
    pageOf([card({ button: [1030, 28], time: 886 }, {}, { button: [1030.6, 28], time: 886, nested: [row({ time: 886 })] }, { button: [700, 24] })]);
    expect(details()).toEqual([]);
  });

  it("compares the rows of one card only: another card has its own edge", () => {
    pageOf([card({ button: [1030, 28] }, { button: [1030, 28] }), card({ button: [600, 32] })]);
    expect(details()).toEqual([]);
  });
});

describe("check:responsive toolbar-height", () => {
  it("fails a 28px sm Button beside the 32px search Input and SegmentedControl (Work's toolbar before 2026-11-24)", () => {
    pageOf([box("toolbar", "div", 0, 32, { attrs: { "data-toolbar": "" }, kids: [box("aligned", "input", 0, 32), box("radiogroup", "div", 0, 32), box("aligned", "button", 2, 28)] })]);
    const f = found("toolbar-height");
    expect(f).toHaveLength(1);
    expect(f[0]!.detail).toBe("28px tall in a toolbar of 32px controls");
    expect(f[0]!.warn).toBeUndefined();
  });

  it("passes a toolbar of 32px controls, counting a SegmentedControl's 28px segments as its 32px track", () => {
    const segments = box("radiogroup", "div", 0, 32, { kids: [box("aligned", "button", 2, 28), box("aligned", "button", 2, 28)] });
    pageOf([box("toolbar", "div", 0, 32, { attrs: { "data-toolbar": "" }, kids: [box("aligned", "input", 0, 32), segments, box("aligned", "button", 0, 32)] })]);
    expect(found("toolbar-height")).toEqual([]);
  });

  it("skips a control marked data-align-skip", () => {
    pageOf([box("toolbar", "div", 0, 32, { attrs: { "data-toolbar": "" }, kids: [box("aligned", "input", 0, 32), box("aligned", "button", 2, 28, { attrs: { "data-align-skip": "" } })] })]);
    expect(found("toolbar-height")).toEqual([]);
  });
});
