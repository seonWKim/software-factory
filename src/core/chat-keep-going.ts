// The Keep going window from the chat (design 04-chat-agent, 08-permissions): the rules of chat.keep-going,
// chat.keep-going.start and chat.keep-going.end (src/api/capabilities/chat.ts). One window at a time, in the stored
// setting permission_window (src/controller/settings/permission-window.setting.ts). A start asks for 1 hour by default
// and at most KEEP_GOING_MAX_HOURS; more is refused and nothing is written. A start while a window runs extends it: the
// same id, its end now plus the hours. End sets the end to now, so the gate reads the stored mode at once and the
// auto-window unit posts the one report and clears the setting on its next tick. The chat only ever holds a start for
// the owner's click (it declares nothing, so the gate holds it in every mode); this file is the one chat-side reader.

import { windowOfJson } from "../controller/settings/permission-window.setting.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import type { PermissionWindow } from "../shared/settings-keys.js";
import { CHAT_CALL_WRITE } from "./authorize.js";

const KEY = "permission_window";
/** The longest window a start may ask for, in hours: a longer one is refused in code. */
export const KEEP_GOING_MAX_HOURS = 4;
/** The hours a start asks for when it names none. */
export const KEEP_GOING_DEFAULT_HOURS = 1;
/** The held capability the card is for. */
export const KEEP_GOING_START = "chat.keep-going.start";

type Reads = Pick<FactoryStore, "listSettingOverrides">;
type Writes = Reads & Pick<FactoryStore, "setSettingOverride">;
const HOUR_MS = 60 * 60_000;

/** The window that runs at `now` (its end after now), or null. */
export async function runningWindow(store: Reads, now: Date): Promise<PermissionWindow | null> {
  const w = windowOfJson((await store.listSettingOverrides()).find((r) => r.key === KEY && r.project === "")?.value);
  return w !== null && Date.parse(w.ends_at) > now.getTime() ? w : null;
}

/** The hours a start asks for: absent is the default; a number above 0 and at most the cap, else null. */
export function hoursOf(value: unknown): number | null {
  if (value === undefined) return KEEP_GOING_DEFAULT_HOURS;
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= KEEP_GOING_MAX_HOURS ? value : null;
}

const TOO_LONG = `Keep going runs above 0 and at most ${KEEP_GOING_MAX_HOURS} hours: nothing was started.`;

/**
 * Starts the window as `actor` at `now`, for the hours asked (hoursOf), in mode full: a new window under `newId()`, or,
 * while one runs, the same window with its end now plus the hours. 400 with nothing written when the hours are not allowed.
 */
export async function startKeepGoing(store: Writes, a: { hours: unknown; actor: string; now: Date; newId: () => string }): Promise<{ status: 400; error: string } | { window: PermissionWindow; extended: boolean }> {
  const hours = hoursOf(a.hours);
  if (hours === null) return { status: 400, error: TOO_LONG };
  const running = await runningWindow(store, a.now);
  const window: PermissionWindow = { id: running?.id ?? a.newId(), mode: "full", ends_at: new Date(a.now.getTime() + hours * HOUR_MS).toISOString() };
  await store.setSettingOverride({ key: KEY, project: "", value: JSON.stringify(window), actor: a.actor });
  return { window, extended: running !== null };
}

/** Ends the running window at `now` (its end set to now), as `actor`; null, with nothing written, when none runs. */
export async function endKeepGoing(store: Writes, a: { actor: string; now: Date }): Promise<PermissionWindow | null> {
  const running = await runningWindow(store, a.now);
  if (running === null) return null;
  const window = { ...running, ends_at: a.now.toISOString() };
  await store.setSettingOverride({ key: KEY, project: "", value: JSON.stringify(window), actor: a.actor });
  return window;
}

/** What a Keep going card shows: the hours asked, or null when they are over the cap (its Start would be refused). */
export interface KeepGoingCard { hours: number | null }

/** A held chat write's Keep going card, read from its arguments (`call write` <capability> <input JSON>); undefined for another write. */
export function keepGoingCardOf(args: readonly string[]): KeepGoingCard | undefined {
  const [capability, json = "{}"] = args;
  if (capability !== KEEP_GOING_START) return undefined;
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch { /* a bad input is a card that cannot start */ }
  return { hours: typeof input === "object" && input !== null ? hoursOf((input as { hours?: unknown }).hours) : null };
}

/** `held` with each call_write of chat.keep-going.start given its card (keep_going), read from the held write's stored arguments. */
export async function withKeepGoingCards<T extends { id: string; tool: string }>(store: Pick<FactoryStore, "getHeldWrite">, held: readonly T[]): Promise<(T & { keep_going?: KeepGoingCard })[]> {
  return Promise.all(held.map(async (h) => {
    if (h.tool !== CHAT_CALL_WRITE.tool) return h;
    const row = await store.getHeldWrite(h.id);
    const card = row === null ? undefined : keepGoingCardOf(row.args);
    return card === undefined ? h : { ...h, keep_going: card };
  }));
}
