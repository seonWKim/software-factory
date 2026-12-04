// The computer run loop (design 05-computer-use): what computer.run (src/api/capabilities/computer.ts) runs over the
// selected Computer plugin. It takes a list of actions and a confirm flag. Without confirm it answers the plan and runs
// nothing: no call reaches the computer. With confirm, the owner's one Confirm for the whole plan, it claims the one run
// slot (a conditional store update with a lease timed by the store's Clock), and before each action checks the app in
// front against the skip list. Typed text that the egress scanner (channel tool_result) finds secret-like is never
// typed, and every screenshot and app list is scanned before it is answered, so nothing reaches the model unscanned. A
// skip-listed app, secret-like text, a scan finding or a failed action stops the run with a reason; the claim is released
// on finish or failure. With no plugin selected it refuses, naming plugins.computer.

import { randomUUID } from "node:crypto";
import type { Computer, ComputerApp, MouseButton, Screenshot } from "../interfaces/computer.js";
import type { EgressScanner } from "../interfaces/egress-scanner.js";
import type { ComputerRunStore } from "../interfaces/factory-store.js";

/** The apps computer use never acts on while they are in front (owner answer 3, 2026-12-05). */
export const SKIP_APPS: readonly string[] = ["Mail", "Messages", "Keychain Access", "1Password", "Bitwarden"];

export const ACTION_KINDS = ["screenshot", "click", "type", "key", "scroll", "move", "list_apps", "focus_app"] as const;
type ActionKind = (typeof ACTION_KINDS)[number];

/** One action: its kind and the fields that kind reads (click and move: x, y; scroll: x, y, dx, dy; type: text; key: keys; focus_app: app). */
export interface ComputerAction {
  kind: ActionKind;
  x?: number;
  y?: number;
  dx?: number;
  dy?: number;
  button?: MouseButton;
  text?: string;
  keys?: string;
  app?: string;
}

/** What one action answered, after its scan: a screenshot's image, or the running apps. */
export interface Observation {
  step: number;
  kind: ActionKind;
  screenshot?: Screenshot;
  apps?: ComputerApp[];
}

/** `planned`: no confirm, nothing ran. `done`: every action ran. `stopped`: the run stopped at a step, `reason` says why. */
export interface ComputerRunAnswer {
  status: "planned" | "done" | "stopped";
  plan: string[];
  observations: Observation[];
  reason: string | null;
}

/** A run that did not start: its HTTP status and why. */
interface ComputerRunRefusal {
  refused: string;
  status: number;
}

export const NO_COMPUTER = "No computer plugin is selected: set plugins.computer in factory.config.json.";
const BUSY = "Another computer run is active; only one runs at a time. Try again when it ends.";
/** How long a claim holds the slot when its run never releases it (a crashed process). */
const COMPUTER_LEASE_MS = 10 * 60_000;

export interface ComputerRunDeps {
  /** The selected plugin; null when plugins.computer is left out. */
  computer: Computer | null;
  store: ComputerRunStore;
  scanner: EgressScanner;
  /** Banks the owner lists (computer.banks, computerBanks): a front window whose title names one stops the run. */
  banks?: readonly string[];
  lease_ms?: number;
  newRunId?: () => string;
}

/** The `computer` block's keys in factory.config.json. */
export const COMPUTER_KEYS = ["banks"] as const;

/** What is wrong with the `computer` block, one line each; [] when it is absent or right. */
export function computerProblems(raw: unknown): string[] {
  const block = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>).computer : undefined;
  if (block === undefined) return [];
  if (typeof block !== "object" || block === null || Array.isArray(block)) return ["computer must be an object with banks"];
  const banks = (block as Record<string, unknown>).banks;
  if (banks === undefined) return [];
  if (!Array.isArray(banks) || !banks.every((b) => typeof b === "string" && b.trim() !== "")) return ["computer.banks must be a list of bank names"];
  return [];
}

/** `computer.banks` from factory.config.json: the bank names a front window's title is matched against; [] when absent. */
export function computerBanks(raw: unknown): readonly string[] {
  const problems = computerProblems(raw);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return (raw as { computer?: { banks?: string[] } } | null)?.computer?.banks ?? [];
}

/** The plan line of one action, or the problem with its fields. */
function planLine(a: ComputerAction): string | { problem: string } {
  const n = (v: number | undefined) => typeof v === "number" && Number.isFinite(v);
  const at = n(a.x) && n(a.y) ? `(${a.x}, ${a.y})` : null;
  switch (a.kind) {
    case "screenshot": return "take a screenshot";
    case "list_apps": return "list the running apps";
    case "click": return at ? `${a.button === "right" ? "right-click" : "click"} at ${at}` : { problem: "click needs x and y" };
    case "move": return at ? `move the pointer to ${at}` : { problem: "move needs x and y" };
    case "scroll": return at && n(a.dx) && n(a.dy) ? `scroll by (${a.dx}, ${a.dy}) at ${at}` : { problem: "scroll needs x, y, dx and dy" };
    case "type": return typeof a.text === "string" ? `type ${JSON.stringify(a.text)}` : { problem: "type needs text" };
    case "key": return a.keys ? `press ${a.keys}` : { problem: "key needs keys" };
    case "focus_app": return a.app ? `bring ${a.app} to the front` : { problem: "focus_app needs app" };
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Why the app in front stops the run, or null: a skip-listed app, or a window whose title names a listed bank. */
function skipReason(apps: readonly ComputerApp[], banks: readonly string[]): string | null {
  const front = apps.find((a) => a.front);
  if (!front) return null;
  const app = SKIP_APPS.find((s) => same(s, front.name));
  if (app) return `${app} is in front, and computer use never acts on it (skip list)`;
  const bank = banks.find((b) => b.trim() !== "" && front.window_title.toLowerCase().includes(b.trim().toLowerCase()));
  return bank ? `the window in front names the bank ${bank}, and computer use never acts on it (skip list)` : null;
}

/** The rules the scanner found in `content` on channel tool_result, or null when it is clean. */
async function findings(scanner: EgressScanner, content: string): Promise<string | null> {
  const r = await scanner.scan("tool_result", content);
  return r.clean ? null : r.findings.map((f) => f.rule).join(", ");
}

/** The plan: one line per action. Typed text the scanner finds secret-like is not echoed back. */
async function planOf(d: ComputerRunDeps, actions: readonly ComputerAction[]): Promise<string[] | ComputerRunRefusal> {
  const plan: string[] = [];
  for (const [i, a] of actions.entries()) {
    const line = planLine(a);
    if (typeof line !== "string") return { status: 400, refused: `Step ${i + 1}: ${line.problem}.` };
    const secret = a.kind === "type" ? await findings(d.scanner, a.text!) : null;
    plan.push(`${i + 1}. ${secret ? `type text that looks like a secret (${secret}): it will not be typed` : line}`);
  }
  return plan;
}

/**
 * Runs `actions` on the selected computer. Without `confirm`: the plan, and nothing runs. With it: the actions in order,
 * each after the skip-list check, under the one run slot. A refusal when no plugin is selected, an action lacks a field
 * or another run holds the slot.
 */
export async function runComputer(d: ComputerRunDeps, actions: readonly ComputerAction[], confirm: boolean): Promise<ComputerRunAnswer | ComputerRunRefusal> {
  if (d.computer === null) return { status: 404, refused: NO_COMPUTER };
  if (actions.length === 0) return { status: 400, refused: "Give at least one action." };
  const plan = await planOf(d, actions);
  if (!Array.isArray(plan)) return plan;
  if (!confirm) return { status: "planned", plan, observations: [], reason: null };
  const run_id = (d.newRunId ?? (() => `cr_${randomUUID()}`))();
  if (!(await d.store.claimComputerRun({ run_id, lease_ms: d.lease_ms ?? COMPUTER_LEASE_MS }))) return { status: 409, refused: BUSY };
  const observations: Observation[] = [];
  const stop = (step: number, why: string): ComputerRunAnswer => ({ status: "stopped", plan, observations, reason: `Step ${step}: ${why}.` });
  try {
    for (const [i, a] of actions.entries()) {
      const step = i + 1;
      const skipped = skipReason(await d.computer.listApps(), d.banks ?? []);
      if (skipped) return stop(step, skipped);
      try {
        const why = await act(d, d.computer, a, step, observations);
        if (why) return stop(step, why);
      } catch (err) {
        return stop(step, `${a.kind} failed: ${(err as Error).message}`);
      }
    }
    return { status: "done", plan, observations, reason: null };
  } finally {
    await d.store.releaseComputerRun(run_id);
  }
}

/** Runs one action and adds what it answered to `out` once scanned; answers why the run stops, or null. */
async function act(d: ComputerRunDeps, c: Computer, a: ComputerAction, step: number, out: Observation[]): Promise<string | null> {
  const at = { x: a.x!, y: a.y! };
  switch (a.kind) {
    case "screenshot": {
      const shot = await c.screenshot();
      const found = await findings(d.scanner, shot.image);
      if (found) return `the screenshot holds what looks like a secret (${found}); it was not returned`;
      out.push({ step, kind: a.kind, screenshot: shot });
      return null;
    }
    case "list_apps": {
      const apps = await c.listApps();
      const found = await findings(d.scanner, JSON.stringify(apps));
      if (found) return `the app list holds what looks like a secret (${found}); it was not returned`;
      out.push({ step, kind: a.kind, apps });
      return null;
    }
    case "type": {
      const found = await findings(d.scanner, a.text!);
      if (found) return `the text to type looks like a secret (${found}); nothing was typed`;
      await c.type(a.text!);
      break;
    }
    case "focus_app": {
      const skip = SKIP_APPS.find((s) => same(s, a.app!));
      if (skip) return `${skip} is on the skip list, and computer use never brings it to the front`;
      await c.focusApp(a.app!);
      break;
    }
    case "click": await c.click(at, a.button); break;
    case "move": await c.move(at); break;
    case "scroll": await c.scroll(at, a.dx!, a.dy!); break;
    case "key": await c.key(a.keys!); break;
  }
  out.push({ step, kind: a.kind });
  return null;
}
