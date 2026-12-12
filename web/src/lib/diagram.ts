// Draws a ```mermaid block as a picture (design 09-dashboard-chat-replies). The text comes from a model and may carry
// words from outside, so it is cleaned first, drawn with mermaid's strict settings and only ever shown as an <img>
// (a blob: URL), where no script, link or outside file works. mermaid loads on the first diagram, from this origin.

/** Past any of these a diagram stays code: drawing runs in the page, so a huge one would hold it up. */
export const DIAGRAM_LIMITS = { chars: 20_000, statements: 600, edges: 400, ms: 10_000 } as const;

export interface DrawnDiagram {
  /** A whole SVG file. */
  svg: string;
  width: number;
  height: number;
  /** The theme's surface colour, which the PNG is filled with. */
  background: string;
}
export type DiagramResult = { ok: true; drawn: DrawnDiagram } | { ok: false; reason: "too_big" | "failed" };

const FRONT_MATTER = /^\s*---[^\S\n]*\n(?:(.*?)\n)?[^\S\n]*---[^\S\n]*(?:\n|$)/s;
/** Colours and links a flowchart or state diagram sets itself: the theme's colours stay readable in light and dark. */
const OWN_STYLE = /^[^\S\n]*(?:classDef|linkStyle|style|click)[^\S\n]+\S.*$/gm;

/** HTML that only dresses a label goes; any other tag shows as text, so none is ever parsed. `<br>` is mermaid's line break and `<<word>>` its stereotype. */
const DRESSING = /<\/?(?:a|b|i|u|em|strong|small|sub|sup|code|span|div|p|font|center)(?:\s[^<>]*)?\/?>/gi;
const TAG = /(?<!<)<(?=\/?(?!br\s*\/?>)[a-z!])/gi;

/** The diagram's own title, if it has one: from its front matter, else its `accTitle:` or `title` line. */
export function diagramTitle(code: string): string | undefined {
  const front = /^[^\S\n]*title:[^\S\n]*(.+)$/m.exec(FRONT_MATTER.exec(code)?.[1] ?? "")?.[1];
  const title = front ?? /^[^\S\n]*(?:accTitle:|title:?[^\S\n])[^\S\n]*(.+)$/m.exec(code)?.[1];
  return title?.trim().replace(/^(["'])(.*)\1$/, "$2") || undefined;
}

/**
 * The text mermaid gets: no `%%{…}%%` directive and no front matter but its title (both can change mermaid's settings),
 * no HTML but `<br>`, no colours or links of a flowchart's own, and no `$$` maths (its drawing needs HTML in the picture).
 */
export function cleanDiagram(code: string): string {
  const title = diagramTitle(code);
  let text = code.replace(/\r\n?/g, "\n").replace(/%%\{[\s\S]*?(?:\}%%|$)/g, "\n").replace(/\${2,}/g, "$").replace(DRESSING, "").replace(TAG, "#lt;");
  let titled = false;
  for (let m = FRONT_MATTER.exec(text); m; m = FRONT_MATTER.exec(text)) {
    text = text.slice(m[0].length);
    titled = true;
  }
  text = text.trim();
  if (/^(?:%%.*\n\s*)*(?:graph|flowchart|stateDiagram)\b/.test(text)) text = text.replace(OWN_STYLE, "");
  return titled && title ? `---\ntitle: ${JSON.stringify(title)}\n---\n${text}` : text;
}

/** The colours of a pie's slices, a mind map's branches, a timeline's periods and a git graph's lines, in turn (mermaid counts twelve). */
const SERIES = ["pill-info-border", "pill-ok-border", "pill-bad-border", "pill-warn-border", "border-strong"];

/** The page's theme tokens as mermaid's `themeVariables`. */
function themeVariables(token: (name: string) => string) {
  const [surface, fill, bg, border, text, quiet] = ["surface", "surface-2", "bg", "border-strong", "text", "text-2"].map(token) as [string, string, string, string, string, string];
  const series = Array.from({ length: 12 }, (_, i) => [i, token(SERIES[i % SERIES.length]!)] as const);
  return {
    ...Object.fromEntries(series.flatMap(([i, colour]) => [[`cScale${i}`, colour], [`cScaleLabel${i}`, text], [`git${i}`, colour], [`gitBranchLabel${i}`, text], [`pie${i + 1}`, colour]])),
    pieSectionTextColor: text,
    pieStrokeColor: surface,
    pieOuterStrokeColor: border,
    pieOpacity: "1",
    rowOdd: surface,
    rowEven: bg,
    gridColor: border,
    xyChart: { plotColorPalette: [token("pill-info-border"), token("accent"), token("pill-warn-border"), token("running")].join() },
    background: surface,
    primaryColor: fill,
    primaryTextColor: text,
    primaryBorderColor: border,
    secondaryColor: token("pill-info-bg"),
    secondaryTextColor: text,
    secondaryBorderColor: token("pill-info-border"),
    tertiaryColor: bg,
    tertiaryTextColor: text,
    tertiaryBorderColor: border,
    mainBkg: surface,
    textColor: text,
    titleColor: text,
    lineColor: quiet,
    edgeLabelBackground: surface,
    clusterBkg: bg,
    clusterBorder: border,
    sequenceNumberColor: surface,
    noteBkgColor: token("pill-warn-bg"),
    noteTextColor: token("pill-warn-fg"),
    noteBorderColor: token("pill-warn-border"),
    archEdgeColor: quiet,
    archEdgeArrowColor: quiet,
    archGroupBorderColor: border,
  };
}

/** Slips of mermaid's own with no HTML labels: a line shows through the words on it, a mindmap shape's text starts at its middle instead of being centred on it, and a journey's text is white in every theme, and Safari draws a sequence diagram's words above the middle of their box. */
const themeCss = (text: string) =>
  `${["rect", "circle", "polygon"].map((shape) => `.mindmap-node:has(> ${shape}) .label text`).join(", ")} { text-anchor: middle; } .edgeLabel rect { opacity: 1 !important; } text.journey-section, text.task { fill: ${text} !important; } text > tspan { dominant-baseline: inherit; }`;

let count = 0;

async function drawNow(text: string): Promise<DiagramResult> {
  const { default: mermaid } = await import("mermaid");
  // mermaid measures its text in the page. The CSP refuses the <style> it puts there, so the box itself has the
  // picture's font and size: the measured text is as wide as the drawn one.
  const box = document.createElement("div");
  box.setAttribute("aria-hidden", "true");
  box.className = "pointer-events-none invisible fixed top-0 right-full w-page-read font-sans text-sm leading-normal";
  document.body.append(box);
  try {
    const font = getComputedStyle(box);
    const root = getComputedStyle(document.documentElement);
    const token = (name: string) => root.getPropertyValue(`--${name}`).trim();
    const variables = themeVariables(token);
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      maxTextSize: DIAGRAM_LIMITS.chars,
      maxEdges: DIAGRAM_LIMITS.edges,
      htmlLabels: false,
      flowchart: { htmlLabels: false, subGraphTitleMargin: { top: 4, bottom: 8 } },
      // Its default puts HTML in the picture, which a canvas refuses to save.
      journey: { textPlacement: "tspan", taskFontFamily: font.fontFamily, titleFontFamily: font.fontFamily },
      themeCSS: themeCss(variables.primaryTextColor),
      theme: "base",
      darkMode: document.documentElement.classList.contains("dark"),
      fontFamily: font.fontFamily,
      themeVariables: { ...variables, darkMode: document.documentElement.classList.contains("dark"), fontFamily: font.fontFamily, fontSize: font.fontSize },
    });
    const { svg } = await mermaid.render(`diagram-${++count}`, text, box);
    return { ok: true, drawn: { ...svgFile(svg), background: variables.background } };
  } finally {
    box.remove();
  }
}

/** mermaid's markup as an SVG file with its real size, which an <img> and a canvas need. */
function svgFile(markup: string): { svg: string; width: number; height: number } {
  const svg = new DOMParser().parseFromString(markup, "text/html").querySelector("svg");
  const [, , width = 0, height = 0] = (svg?.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  if (!svg || !(width > 0) || !(height > 0)) throw new Error("mermaid drew nothing");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  return { svg: new XMLSerializer().serializeToString(svg), width: Math.ceil(width), height: Math.ceil(height) };
}

const later = (ms: number) => new Promise<never>((_, no) => setTimeout(() => no(new Error("timed out")), ms));
/** mermaid's settings are global, so diagrams are drawn one at a time. */
let queue: Promise<unknown> = Promise.resolve();

/** Draws a diagram in the current theme. Never throws: a text with an error, or one past the limits, says why. */
export function drawDiagram(code: string): Promise<DiagramResult> {
  if (code.length > DIAGRAM_LIMITS.chars || code.split(/[\n;&]/).length > DIAGRAM_LIMITS.statements) return Promise.resolve({ ok: false, reason: "too_big" });
  const result = queue.then(() => Promise.race([drawNow(cleanDiagram(code)), later(DIAGRAM_LIMITS.ms)])).catch((): DiagramResult => ({ ok: false, reason: "failed" }));
  queue = result;
  return result;
}

/** A canvas side past this, or an area past its square over four, is refused by some browsers. */
const MAX_SIDE = 16_000;
const PNG_MARGIN = 16;

/** The drawn picture (`src`, its blob: URL) as a PNG at twice its size, on the theme's surface colour. */
export async function diagramPng({ width, height, background }: DrawnDiagram, src: string): Promise<Blob> {
  const image = new Image();
  image.src = src;
  await image.decode();
  const [w, h] = [width + 2 * PNG_MARGIN, height + 2 * PNG_MARGIN];
  const scale = Math.min(2, MAX_SIDE / Math.max(w, h), MAX_SIDE / 2 / Math.sqrt(w * h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const paint = canvas.getContext("2d")!;
  paint.fillStyle = background;
  paint.fillRect(0, 0, canvas.width, canvas.height);
  paint.scale(scale, scale);
  paint.drawImage(image, PNG_MARGIN, PNG_MARGIN, width, height);
  return new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("no PNG"))), "image/png"));
}
