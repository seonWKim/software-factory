// The Keep going window from the chat (design 04-chat-agent, 08-permissions): the rules of chat.keep-going,
// chat.keep-going.start and chat.keep-going.end (src/api/capabilities/chat.ts). One window at a time, in the stored
// setting permission_window (src/controller/settings/permission-window.setting.ts). A start asks for 1 hour by default
// and at most KEEP_GOING_MAX_HOURS; more is refused and nothing is written. A start while a window runs extends it: the
// same id, its end now plus the hours. End sets the end to now, so the gate reads the stored mode at once and the
// auto-window unit posts the one report and clears the setting on its next tick. The chat only ever holds a start for
// the owner's click (it declares nothing, so the gate holds it in every mode); this file is the one chat-side reader.

import { windowOfJson } from "../controller/settings/permission-window.setting.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import { newMessageId } from "../shared/envelope.js";
import type { PermissionWindow } from "../shared/settings-keys.js";
import { CHAT_CALL_WRITE, CHAT_WRITES, permissionGate } from "./authorize.js";

const KEY = "permission_window";
/** The longest window a start may ask for, in hours: a longer one is refused in code. */
export const KEEP_GOING_MAX_HOURS = 4;
/** The hours a start asks for when it names none. */
const KEEP_GOING_DEFAULT_HOURS = 1;
/** The held capability the card is for. */
const KEEP_GOING_START = "chat.keep-going.start";

type Reads = Pick<FactoryStore, "listSettingOverrides">;
type Writes = Reads & Pick<FactoryStore, "setSettingOverride">;
const HOUR_MS = 60 * 60_000;

/** The stored window, ended or not, or null. */
async function storedWindow(store: Reads): Promise<PermissionWindow | null> {
  return windowOfJson((await store.listSettingOverrides()).find((r) => r.key === KEY && r.project === "")?.value);
}

/** The window that runs at `now` (its end after now), or null. */
async function runningWindow(store: Reads, now: Date): Promise<PermissionWindow | null> {
  const w = await storedWindow(store);
  return w !== null && Date.parse(w.ends_at) > now.getTime() ? w : null;
}

/** The hours a start asks for: absent is the default; a number above 0 and at most the cap, else null. */
function hoursOf(value: unknown): number | null {
  if (value === undefined) return KEEP_GOING_DEFAULT_HOURS;
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= KEEP_GOING_MAX_HOURS ? value : null;
}

const TOO_LONG = `Keep going runs above 0 and at most ${KEEP_GOING_MAX_HOURS} hours: nothing was started.`;

/**
 * Starts the window as `actor` at `now`, for the hours asked (hoursOf), in mode full: a new window under `newId()`, or,
 * while one is stored, ended or not, the same window with its end now plus the hours. An ended window is stored until
 * the auto-window unit has posted its report, so keeping its id lets that one report cover both parts and none is lost;
 * the unit's report is keyed by the id, so a race with its post and clear gives at most one report per id.
 * `extended` says a window was still running. 400 with nothing written when the hours are not allowed.
 */
async function startKeepGoing(store: Writes, a: { hours: unknown; actor: string; now: Date; newId: () => string }): Promise<{ status: 400; error: string } | { window: PermissionWindow; extended: boolean }> {
  const hours = hoursOf(a.hours);
  if (hours === null) return { status: 400, error: TOO_LONG };
  const stored = await storedWindow(store);
  const window: PermissionWindow = { id: stored?.id ?? a.newId(), mode: "full", ends_at: new Date(a.now.getTime() + hours * HOUR_MS).toISOString() };
  await store.setSettingOverride({ key: KEY, project: "", value: JSON.stringify(window), actor: a.actor });
  return { window, extended: stored !== null && Date.parse(stored.ends_at) > a.now.getTime() };
}

/** Ends the running window at `now` (its end set to now), as `actor`; null, with nothing written, when none runs. */
export async function endKeepGoing(store: Writes, a: { actor: string; now: Date }): Promise<PermissionWindow | null> {
  const running = await runningWindow(store, a.now);
  if (running === null) return null;
  const window = { ...running, ends_at: a.now.toISOString() };
  await store.setSettingOverride({ key: KEY, project: "", value: JSON.stringify(window), actor: a.actor });
  return window;
}

type Refusal = { status: number; error: string };
type Shown = { id: string; ends_at: string };
const shownOf = (w: PermissionWindow): Shown => ({ id: w.id, ends_at: w.ends_at });
const NO_ACTOR: Refusal = { status: 503, error: "No acting user: the window was not changed." };

/**
 * The chat's own tools (CHAT_WRITES but call_write, whose capabilities are the without_asking areas) as the gate
 * decides them in a window, mode full: `runs` it runs without asking, `asks` it holds for the owner's click.
 */
export function chatWritesInWindow(): { runs: string[]; asks: string[] } {
  const own = CHAT_WRITES.filter((w) => w.tool !== CHAT_CALL_WRITE.tool);
  const held = (w: (typeof own)[number]) => permissionGate({ mode: "full", reversible: undefined, origin: "agent", in_chat_turn: true, command: w.command, chat_tool: w.tool }).outcome === "hold";
  return { runs: own.filter((w) => !held(w)).map((w) => w.tool), asks: own.filter(held).map((w) => w.tool) };
}

/** chat.keep-going's answer: the running window, the areas of `capabilities` (POST) that declare without_asking, the chat's own tools the window runs and holds (chatWritesInWindow), and the cap. */
export async function readKeepGoing(store: Reads, now: Date, capabilities: readonly { method: string; area: string; without_asking?: boolean }[]) {
  const w = await runningWindow(store, now);
  const areas = capabilities.filter((c) => c.method === "POST" && c.without_asking === true).map((c) => c.area);
  const { runs, asks } = chatWritesInWindow();
  return { window: w && shownOf(w), without_asking: [...new Set(areas)], chat_runs: runs, chat_asks: asks, max_hours: KEEP_GOING_MAX_HOURS };
}

/** chat.keep-going.start's answer as acting user `actor` (none: 503): startKeepGoing under a new `win_` id. */
export async function startAnswer(store: Writes, a: { hours: unknown; actor: string | null | undefined; now: Date }): Promise<Refusal | { window: Shown; extended: boolean }> {
  if (a.actor === undefined || a.actor === null) return NO_ACTOR;
  const r = await startKeepGoing(store, { hours: a.hours, actor: a.actor, now: a.now, newId: () => `win_${newMessageId()}` });
  return "status" in r ? r : { window: shownOf(r.window), extended: r.extended };
}

/** chat.keep-going.end's answer as acting user `actor` (none: 503): whether a running window was ended. */
export async function endAnswer(store: Writes, a: { actor: string | null | undefined; now: Date }): Promise<Refusal | { ended: boolean }> {
  if (a.actor === undefined || a.actor === null) return NO_ACTOR;
  return { ended: (await endKeepGoing(store, { actor: a.actor, now: a.now })) !== null };
}

/** What a Keep going card shows: the hours asked, or null when they are over the cap (its Start would be refused). */
interface KeepGoingCard { hours: number | null }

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
