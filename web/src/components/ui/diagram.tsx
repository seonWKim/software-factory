import { Download } from "lucide-react";
import { type ReactNode, createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n/index.js";
import { cn } from "../../lib/cn.js";
import { type DrawnDiagram, diagramPng, diagramTitle, drawDiagram } from "../../lib/diagram.js";
import { Button } from "./button.js";
import { ButtonRow } from "./button-row.js";
import { FOCUS } from "./control.js";
import { ModalPanel } from "./dialog.js";

// A ```mermaid block as a picture (design 09-dashboard-chat-replies). Markdown renders every such block through Diagram;
// only a view inside DrawDiagrams draws it (a finished chat reply), everywhere else it stays a code block.

/** True where mermaid blocks are drawn. */
export const DrawDiagrams = createContext(false);

/** `code` as a picture inside DrawDiagrams, else `children`, its code block. */
export function Diagram({ code, children }: { code: string; children: ReactNode }) {
  return useContext(DrawDiagrams) ? <DrawnBlock key={code} code={code}>{children}</DrawnBlock> : children;
}

/** The page's theme as one word, again at each change: the choice in Settings, the chat, or the system's own light and dark. */
function useThemeKey(): string {
  return useSyncExternalStore(
    (changed) => {
      const seen = new MutationObserver(changed);
      seen.observe(document.documentElement, { attributeFilter: ["class", "data-theme"] });
      return () => seen.disconnect();
    },
    () => `${document.documentElement.classList.contains("dark") ? "dark" : "light"} ${document.documentElement.dataset.theme ?? ""}`,
  );
}

/** The SVG as a blob: URL, freed when it changes or leaves the page. */
function useSvgUrl(svg: string | undefined): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (svg === undefined) return;
    const u = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [svg]);
  return url;
}

/** The most of the window's height a picture takes in the text (the button's max height). */
const INLINE_HEIGHT = 0.7;
/** A tall picture is made smaller to fit that height, down to this; past it its top shows at full size, and the large view has the rest. */
const SMALLEST = 0.5;
/** The large view: at least the picture's own size (the panel scrolls), and up to this many times it where it fits. */
const LARGE_SCALE = 2;
/** What the large view's panel keeps for itself: its gutters, padding and header. */
const PANEL_SPACE = { x: 88, y: 132 };

function sizes({ width, height }: DrawnDiagram) {
  const fit = Math.min(1, (window.innerHeight * INLINE_HEIGHT) / height);
  const cut = fit < SMALLEST;
  const fits = Math.min((window.innerWidth - PANEL_SPACE.x) / width, (window.innerHeight - PANEL_SPACE.y) / height);
  const large = Math.max(1, Math.min(LARGE_SCALE, fits));
  const at = (scale: number) => ({ width: Math.round(width * scale), height: Math.round(height * scale) });
  return { cut, inline: at(cut ? 1 : fit), large: at(large) };
}

/** A column read to its end stays there when a picture takes the place of its code. */
const NEAR_END = 80;

function DrawnBlock({ code, children }: { code: string; children: ReactNode }) {
  const theme = useThemeKey();
  const [drawn, setDrawn] = useState<DrawnDiagram>();
  const [problem, setProblem] = useState<"too_big" | "failed">();
  const [showCode, setShowCode] = useState(false);
  const [large, setLarge] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const url = useSvgUrl(drawn?.svg);
  const codeId = useId();
  const box = useRef<HTMLDivElement>(null);
  const end = useRef<Element | null>(null);

  useEffect(() => {
    let live = true;
    void drawDiagram(code).then((r) => {
      if (!live) return;
      const column = box.current?.closest("[data-scroll-root]");
      end.current = column && column.scrollHeight - column.scrollTop - column.clientHeight < NEAR_END ? column : null;
      setDrawn(r.ok ? r.drawn : undefined);
      setProblem(r.ok ? undefined : r.reason);
    });
    return () => {
      live = false;
    };
  }, [code, theme]);
  const picture = drawn && url ? { ...sizes(drawn), url, drawn } : undefined;
  const shown = picture !== undefined;
  useLayoutEffect(() => {
    if (end.current) end.current.scrollTop = end.current.scrollHeight;
  }, [shown, problem]);

  if (!picture) {
    return (
      <div ref={box} className="min-w-0 space-y-2">
        {children}
        {problem && <p className="text-sm text-text-2">{t(problem === "too_big" ? "chat.diagramTooBig" : "chat.diagramFailed")}</p>}
      </div>
    );
  }

  const title = diagramTitle(code);
  const alt = title ? t("chat.diagramTitled", { title }) : t("chat.diagramAlt");
  const save = async () => {
    try {
      const link = document.createElement("a");
      const png = URL.createObjectURL(await diagramPng(picture.drawn, picture.url));
      link.href = png;
      link.download = `${title?.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60) || "diagram"}.png`;
      link.click();
      // The browser reads the file after the click returns.
      setTimeout(() => URL.revokeObjectURL(png), 60_000);
      setUnsaved(false);
    } catch {
      setUnsaved(true);
    }
  };
  return (
    <div ref={box} data-diagram className="min-w-0 space-y-2">
      <button type="button" data-thumb title={t("chat.diagramOpen")} onClick={() => setLarge(true)} className={cn("flex max-h-[75vh] w-full cursor-zoom-in items-start justify-center overflow-hidden rounded-box border border-border bg-surface p-3 hover:border-border-strong", FOCUS)}>
        <img src={picture.url} alt={alt} {...picture.inline} className="h-auto max-w-full" />
      </button>
      {picture.cut && <p className="text-xs text-text-2">{t("chat.diagramCut")}</p>}
      <ButtonRow>
        <Button size="sm" variant="ghost" flush aria-expanded={showCode} aria-controls={codeId} onClick={() => setShowCode(!showCode)}>{t(showCode ? "chat.diagramHideCode" : "chat.diagramShowCode")}</Button>
        <Button size="sm" onClick={() => void save()}>
          <Download aria-hidden className="size-3.5" />
          {t("chat.diagramDownload")}
        </Button>
      </ButtonRow>
      {unsaved && <p role="alert" className="text-sm text-text-2">{t("chat.diagramUnsaved")}</p>}
      <div id={codeId} hidden={!showCode}>{showCode && children}</div>
      {large && (
        <ModalPanel title={title ?? t("chat.diagramPanel")} size="full" onClose={() => setLarge(false)}>
          <img src={picture.url} alt={alt} {...picture.large} className="mx-auto max-w-none" />
        </ModalPanel>
      )}
    </div>
  );
}
