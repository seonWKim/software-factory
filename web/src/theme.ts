import { useSyncExternalStore } from "react";
import { type AppearanceReadOutput, appearanceRead, appearanceWrite } from "./api/generated.js";
import { getJson } from "./api/client.js";
import type { Session } from "./api/overview.js";
import { API } from "./api/routes.js";

// The owner's appearance is one server setting (design 09-dashboard-shell, `appearance`), read and set through
// appearance.read and appearance.write, which the chat calls too: mode (System, the default, follows the system
// colour scheme; Light; Dark), the named theme and see-through. This browser keeps a copy of the last answer only to
// paint the first frame before the server answers; the server's answer wins. Storage can throw (private mode, blocked
// site data), so every access is guarded and the page still works without it.

export type ThemeChoice = AppearanceReadOutput["mode"];
export type Appearance = AppearanceReadOutput;

export const THEME_KEY = "sf-theme";

const DARK_QUERY = "(prefers-color-scheme: dark)";
/** The theme with no `data-theme` override: tokens.css's `:root` and `.dark`. */
const DEFAULT_THEME = "gongbang";
const DEFAULT: Appearance = { mode: "system", theme: DEFAULT_THEME, see_through: false };

/** This browser's copy of the last appearance; the server default when there is none, or when storage is unavailable. */
export function storedChoice(): Appearance {
  try {
    const v = JSON.parse(localStorage.getItem(THEME_KEY) ?? "null") as Partial<Appearance> | null;
    if (v !== null && typeof v === "object") return { ...DEFAULT, ...v };
  } catch {
    // no storage, or not this shape: fall through
  }
  return DEFAULT;
}

function saveCopy(a: Appearance): void {
  try {
    localStorage.setItem(THEME_KEY, JSON.stringify(a));
  } catch {
    // no storage: the next load paints the default until the server answers
  }
}

function setDark(dark: boolean): void {
  document.documentElement.classList.toggle("dark", dark);
}

/** Show the appearance once, with no listener: main.tsx paints it before the first render to avoid a flash. */
export function paintChoice(a: Appearance): void {
  setDark(a.mode === "system" ? typeof matchMedia === "function" && matchMedia(DARK_QUERY).matches : a.mode === "dark");
  if (a.theme === DEFAULT_THEME) document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", a.theme);
}

/**
 * Show the appearance. System follows the system colour scheme now and while the page is open; the returned
 * function removes that listener (call it before the next choice or on unmount). Light and Dark listen to nothing.
 */
function applyChoice(a: Appearance): () => void {
  paintChoice(a);
  if (a.mode !== "system" || typeof matchMedia !== "function") return () => {};
  const query = matchMedia(DARK_QUERY);
  const onChange = (e: MediaQueryListEvent) => setDark(e.matches);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

// The page's one current appearance, shared by the app shell (which starts it), Settings' Appearance card and the More menu.
let current: Appearance | null = null;
let stopListening: () => void = () => {};
/** Bumped by each choice, so a server read that started before it does not undo it. */
let choices = 0;
const listeners = new Set<() => void>();

function show(a: Appearance): void {
  current = a;
  saveCopy(a);
  stopListening();
  stopListening = applyChoice(a);
  for (const l of listeners) l();
}

/** Applies the browser's copy, then the server's appearance (the app shell, on mount); the returned function removes its system listener. */
export function startTheme(): () => void {
  current = storedChoice();
  stopListening = applyChoice(current);
  const before = choices;
  appearanceRead({}).then((a) => void (choices === before && show(a)), () => {
    // the server did not answer: the copy stays
  });
  return () => {
    stopListening();
    stopListening = () => {};
  };
}

/** Shows `choice` now and saves it through appearance.write: the old choice's system listener goes, the new one's comes. */
export function chooseTheme(choice: ThemeChoice): void {
  choices += 1;
  show({ ...(current ?? storedChoice()), mode: choice });
  void getJson<Session>(API.session).then((s) => appearanceWrite(s.csrf_token, { mode: choice })).catch(() => {
    // not saved: the choice lasts for this page and this browser's copy
  });
}

/** The current mode, re-rendering when Settings or the More menu changes it. */
export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => (current ?? storedChoice()).mode,
  );
}
