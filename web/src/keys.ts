import { useEffect, useRef } from "react";
import { BASE, WORK_PATH } from "./pages.js";

// The app's keyboard shortcuts (design §9). One listener on the document. None fires while focus is in an input,
// textarea, select or contenteditable element (⌘B alone does), nor with Ctrl, Alt or Shift held (⌘K and ⌘B are the chords here; ⌘Z is the
// Tasks page's own listener, through isUndo).

/** The help list's groups, in the order it shows them. */
export const SHORTCUT_GROUPS = ["general", "navigation", "chat", "rows", "tasks"] as const;
export type ShortcutGroup = (typeof SHORTCUT_GROUPS)[number];

/** One shortcut for the help list: the keys as typed, its group, and the catalog key of what they do. */
export interface Shortcut {
  keys: string;
  group: ShortcutGroup;
  what: "keys.search" | "keys.help" | "keys.refresh" | "keys.column" | "keys.goChat" | "keys.goTasks" | "keys.goCalendar" | "keys.goHealth" | "keys.goRules" | "keys.goPlugins" | "keys.goSettings" | "keys.goWork" | "keys.chatCommand" | "keys.chatThing" | "keys.chatSkill" | "keys.next" | "keys.prev" | "keys.open" | "keys.primary" | "keys.addTask" | "keys.editTask" | "keys.deleteTask" | "keys.undoDone";
}

// The chat group's signs are typed in the message box and read there (web/src/views/chat-picker.tsx).
export const SHORTCUTS: readonly Shortcut[] = [
  { keys: "⌘K", group: "general", what: "keys.search" },
  { keys: "?", group: "general", what: "keys.help" },
  { keys: "r", group: "general", what: "keys.refresh" },
  { keys: "⌘B", group: "general", what: "keys.column" },
  { keys: "g c", group: "navigation", what: "keys.goChat" },
  { keys: "g t", group: "navigation", what: "keys.goTasks" },
  { keys: "g e", group: "navigation", what: "keys.goCalendar" },
  { keys: "g h", group: "navigation", what: "keys.goHealth" },
  { keys: "g r", group: "navigation", what: "keys.goRules" },
  { keys: "g p", group: "navigation", what: "keys.goPlugins" },
  { keys: "g s", group: "navigation", what: "keys.goSettings" },
  { keys: "g w", group: "navigation", what: "keys.goWork" },
  { keys: "g a", group: "navigation", what: "keys.goWork" },
  { keys: "/", group: "chat", what: "keys.chatCommand" },
  { keys: "@", group: "chat", what: "keys.chatThing" },
  { keys: "$", group: "chat", what: "keys.chatSkill" },
  { keys: "j", group: "rows", what: "keys.next" },
  { keys: "k", group: "rows", what: "keys.prev" },
  { keys: "Enter", group: "rows", what: "keys.open" },
  { keys: "p", group: "rows", what: "keys.primary" },
  { keys: "q", group: "tasks", what: "keys.addTask" },
  { keys: "e", group: "tasks", what: "keys.editTask" },
  { keys: "Delete", group: "tasks", what: "keys.deleteTask" },
  { keys: "⌘Z", group: "tasks", what: "keys.undoDone" },
];

/** After `g`, the page a key goes to: each page of the rail (its tooltip shows the key, `goKey`) and the Work tab. */
export const GO_KEYS: Readonly<Record<string, string>> = {
  c: `${BASE}chat`,
  t: `${BASE}tasks`,
  e: `${BASE}calendar`,
  h: `${BASE}health`,
  r: `${BASE}rules`,
  p: `${BASE}plugins`,
  s: `${BASE}settings`,
  w: WORK_PATH,
  a: WORK_PATH,
};

/** The keys that open the page at `href`, as typed ("g c"); undefined when it has none. */
export const goKey = (href: string): string | undefined => {
  const key = Object.keys(GO_KEYS).find((k) => GO_KEYS[k] === href);
  return key && `g ${key}`;
};

/** The Tasks page's quick-add field: `q` focuses it, so the key does nothing on a page without one. */
export const QUICK_ADD_ATTR = "data-quick-add";

/**
 * The key that adds a task from the Tasks page quick-add field, the owner's `tasks_add_key` setting read through GET
 * /api/v1/tasks (design 02-tasks): `enter` (the default) or `cmd-enter`, where plain Enter adds nothing.
 */
export type QuickAddKey = "enter" | "cmd-enter";

/** The submit key as the hint shows it, and as `aria-keyshortcuts` names it. */
export const QUICK_ADD_KEYS: Readonly<Record<QuickAddKey, { label: string; aria: string }>> = {
  enter: { label: "Enter", aria: "Enter" },
  "cmd-enter": { label: "⌘Enter", aria: "Meta+Enter" },
};

/**
 * True when `e` adds the quick-add field's task under `key`: Enter alone, or ⌘Enter (metaKey only: no Ctrl, Alt or
 * Shift). A key that ends an IME composition never adds.
 */
export function isQuickAddSubmit(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing">, key: QuickAddKey): boolean {
  if (e.key !== "Enter" || e.isComposing || e.ctrlKey || e.altKey || e.shiftKey) return false;
  return e.metaKey === (key === "cmd-enter");
}

/** How long `g` waits for its second key. */
const G_MS = 1000;

const ROWS = "main [data-key]";

/** True when the event's target is a place the user types in. */
function inField(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return false;
  return el.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !== null;
}

/**
 * True for ⌘Z outside a field (metaKey only: no Ctrl, Alt or Shift), the Tasks page's undo of its last completion. In a
 * field the browser keeps its own undo of the typing.
 */
export function isUndo(e: KeyboardEvent): boolean {
  return !e.defaultPrevented && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "z" && !inField(e.target);
}

/**
 * Marks the row `step` away from the selected one (the first when none is) and scrolls it into view. A focusable row
 * (a Tasks page row) also takes focus, so its own keys (`e` edits, Delete deletes) act on it.
 */
function moveSelection(step: 1 | -1): void {
  const rows = [...document.querySelectorAll<HTMLElement>(ROWS)];
  if (rows.length === 0) return;
  const at = rows.findIndex((r) => r.dataset.selected === "true");
  const next = rows[at < 0 ? (step === 1 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, at + step))]!;
  for (const r of rows) clearRow(r);
  next.dataset.selected = "true";
  next.style.outline = "2px solid currentColor";
  next.style.outlineOffset = "-2px";
  next.scrollIntoView?.({ block: "nearest" });
  if (next.tabIndex >= 0) next.focus({ preventScroll: true });
}

function clearRow(r: HTMLElement): void {
  delete r.dataset.selected;
  r.style.outline = "";
  r.style.outlineOffset = "";
}

/** Opens the selected row: a click on its first link, so it navigates as a click does. */
function openSelection(): boolean {
  const row = document.querySelector<HTMLElement>(`${ROWS}[data-selected="true"]`);
  const link = row?.querySelector<HTMLAnchorElement>("a[href]");
  if (!link) return false;
  link.click();
  return true;
}

/** Presses the selected row's primary action (a Needs-you row's button marked `data-shortcut="p"`; Merge has none). */
function pressPrimary(): boolean {
  const button = document.querySelector<HTMLButtonElement>(`${ROWS}[data-selected="true"] [data-shortcut="p"]`);
  if (!button || button.disabled) return false;
  button.click();
  return true;
}

/** True for ⌘ with `key` (no Ctrl, no Alt). */
const isChord = (e: KeyboardEvent, key: string): boolean => e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === key;

/**
 * ⌘B calls `toggle`, while the toggle of the page's side column is on the page (shell/side-column.tsx). In a field too,
 * since the fields take plain text and the Chat page's message box nearly always has the focus.
 */
export function useColumnKey(toggle: () => void): void {
  const latest = useRef(toggle);
  latest.current = toggle;
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isChord(e, "b")) return;
      e.preventDefault();
      latest.current();
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);
}

/** Installs the shortcuts. `path` clears the row selection on a page change. */
export function useShortcuts({ navigate, openSearch, openHelp, refresh, path }: { navigate: (to: string) => void; openSearch: () => void; openHelp: () => void; refresh: () => void; path: string }): void {
  const g = useRef(0);
  const handlers = useRef({ navigate, openSearch, openHelp, refresh });
  handlers.current = { navigate, openSearch, openHelp, refresh };
  useEffect(() => {
    for (const r of document.querySelectorAll<HTMLElement>(ROWS)) clearRow(r);
  }, [path]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || inField(e.target)) return;
      const h = handlers.current;
      if (isChord(e, "k")) {
        e.preventDefault();
        h.openSearch();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const pending = g.current !== 0 && Date.now() - g.current < G_MS;
      g.current = 0;
      if (pending) {
        const to = GO_KEYS[e.key];
        if (to !== undefined) {
          e.preventDefault();
          h.navigate(to);
        }
        return;
      }
      if (e.key === "g") g.current = Date.now();
      else if (e.key === "?") h.openHelp();
      else if (e.key === "r") h.refresh();
      else if (e.key === "q") {
        const field = document.querySelector<HTMLElement>(`[${QUICK_ADD_ATTR}]`);
        if (field) {
          e.preventDefault();
          field.focus();
        }
      } else if (e.key === "p") pressPrimary();
      else if (e.key === "j") moveSelection(1);
      else if (e.key === "k") moveSelection(-1);
      else if (e.key === "Enter" && !(e.target as HTMLElement | null)?.closest?.("a, button") && openSelection()) e.preventDefault();
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);
}
