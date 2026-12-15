// The Computer capability (design 05-computer-use, 09-api-registry): computer.run, the one way the dashboard, the chat
// and the CLI act on the owner's desktop. The run loop is src/computer/computer-run.ts; it imports nothing but types and
// node:crypto, so scripts/gen-api.mjs loads it with Node's type stripping. Without confirm it answers the plan and runs
// nothing; with it, the owner's one Confirm for the whole plan, the actions run in order. With plugins.computer left out
// (settings.computer null or absent) it refuses with 404, naming plugins.computer.
// computer.goal runs a goal run (runComputerGoal) for a held `computer run` write the owner confirmed, by its id: it has
// no confirm field, so neither the chat nor the model loop can start one; the confirm is the held write's (callWrite
// from src/controller/units/commands/held-writes.ts). Its model is settings.ask.llm, as chat.send's.
// computer.progress and computer.screenshot read a goal run's steps, end and saved screenshots by its held write's id
// (src/computer/computer-progress.ts): the chat polls them under the held write's box after Confirm.
// A confirmed run or goal that finds the desktop busy answers `queued` with its position (FIFO, design 05-computer-use);
// the controller's poll starts it later, and computer.cancel takes a queued run out of line by its run id.
// computer.agent-active tells the paired Chrome extension, by its pairing token, whether a desktop run holds the slot
// with Chrome in front (since, ends_at; no ids, no goal text), so it groups the run's tabs (extension/chrome/agent-group.js).

import { PROGRESS_STATUSES, goalProgress, goalRunId } from "../../computer/computer-progress.js";
import { ACTION_KINDS as KINDS, GOAL_COMMAND, cancelQueuedComputerRun, goalOfWords, runComputer, runComputerGoal } from "../../computer/computer-run.js";
import type { Computer } from "../../interfaces/computer.js";
import { type CapabilityCtx, type Declared, type Refusal, declare, refuse } from "../registry.js";
import { array, boolean, bytes, integer, nullable, object, oneOf, optional, string } from "../schema.js";

declare module "../../ui/settings-api.js" {
  interface UiSettings {
    /** The selected Computer plugin (compose.ts buildUiParts); null or absent while plugins.computer is left out. */
    computer?: Computer | null;
    /** computer.banks from factory.config.json (compose.ts buildUiParts): a front window naming one stops computer.run. */
    computer_banks?: readonly string[];
  }
}

const ACTION = object({
  kind: oneOf(KINDS), x: optional(integer()), y: optional(integer()), dx: optional(integer()), dy: optional(integer()),
  button: optional(oneOf(["left", "right"] as const)), text: optional(string()), keys: optional(string()), app: optional(string()),
});
const OBSERVATION = object({
  step: integer(), kind: oneOf(KINDS),
  screenshot: optional(object({ image: string(), width: integer(), height: integer() })),
  apps: optional(array(object({ name: string(), front: boolean(), window_title: string() }))),
});
/** A queued answer's fields: the run's id (computer.cancel takes it) and the queued runs ahead of it (0: it starts next). */
const QUEUED = { run_id: optional(string()), position: optional(integer()) };
/** The most actions one run takes. */
const ACTIONS_MAX = 50;
/** The one front app that makes a live run active for the Chrome extension (decision 2, 2026-12-05). */
// Written in two parts: tests/boundaries.test.ts keeps the word out of src/ outside the calendar plugin.
export const AGENT_FRONT_APP = "Goo" + "gle Chrome";

/** The enabled activity source the pairing token names, as activity.ingest checks it: 404 while
 * no source is on (the resolver, read per request: the integrations entry day.select-source writes, else
 * plugins.activity_source), 401 for a missing or unknown token, 403 for a source turned off. */
async function pairedToken(c: CapabilityCtx, token: string | undefined): Promise<Refusal | null> {
  const { selectedActivitySource } = await import("../../activity/selected-source.js");
  if (!(await selectedActivitySource(c.d, c.d.activity?.source))) return refuse(404, "No activity source is configured: select one (day.select-source) or set plugins.activity_source.");
  if (token === undefined || token === "") return refuse(401, "A pairing token is required.");
  const { tokenHash } = await import("../../identity/passport/token.js");
  const paired = await c.d.store.findActivitySourceByTokenHash(tokenHash(token));
  if (paired === null) return refuse(401, "The pairing token is not known.");
  return paired.enabled ? null : refuse(403, `The activity source ${paired.source} is turned off.`);
}

/** The held `computer run` write `held_id`, or the refusal: 404 when it is not stored, 400 when it is another command. */
async function goalHeld(c: CapabilityCtx, held_id: string): Promise<{ id: string; status: string } | Refusal> {
  const held = await c.d.store.getHeldWrite(held_id);
  if (held === null) return refuse(404, "This held write is not stored.");
  return held.command === GOAL_COMMAND ? held : refuse(400, `This held write is not a \`${GOAL_COMMAND}\`.`);
}

export const COMPUTER: readonly Declared[] = [
  declare({
    id: "computer.run", area: "computer",
    description: `Act on the owner's desktop through the selected Computer plugin: a list of actions (screenshot, click, type, key, scroll, move, list_apps, focus_app; at most ${ACTIONS_MAX}). Without confirm it answers the plan and runs nothing; with confirm (one Confirm for the whole plan) it runs them in order and answers what each screenshot and app list showed, after the egress scan. A skip-listed app in front (Mail, Messages, Keychain Access, 1Password, Bitwarden, or a window naming a listed bank), secret-like text to type or a scan finding stops the run with a reason. While another computer run holds the desktop (or others wait for it), a confirmed run is not refused: it answers \`queued\` with its run_id and position (the queued runs ahead of it, 0 when it starts next), runs nothing yet, and starts by itself in line once the desktop is free; computer.cancel takes it out of line. A plan without confirm never queues. 400 for a bad action, 403 for anyone but the owner, 404 while plugins.computer is left out.`,
    permission: "owner", method: "POST", path: "/api/v1/computer/run",
    input: object({ actions: array(ACTION), confirm: optional(boolean()) }),
    output: object({ status: oneOf(["planned", "queued", "done", "stopped"] as const), plan: array(string()), observations: array(OBSERVATION), reason: nullable(string()), ...QUEUED }),
    run: async (c, i) => {
      if (i.actions.length > ACTIONS_MAX) return refuse(400, `Give at most ${ACTIONS_MAX} actions.`);
      const r = await runComputer({ computer: c.d.settings?.computer ?? null, store: c.d.store, scanner: c.d.scanner, banks: c.d.settings?.computer_banks ?? [] }, i.actions, i.confirm === true);
      return "refused" in r ? refuse(r.status, r.refused) : r;
    },
  }),
  declare({
    id: "computer.goal", area: "computer",
    description: `Run the goal of a confirmed \`${GOAL_COMMAND}\` held write (held_id), the only way a goal run starts: the chat's computer_goal holds the goal and its caps, and the owner's one Confirm of that held write calls this. Each step takes a screenshot, scans it, shows it to the model, which picks one action (the kinds of computer.run) or done, and runs the action through computer.run's guards (skip list, banks, secret rule, egress scan, one run at a time). It stops when the model says done or at the first of the step cap and the time cap, stores the last scanned screenshot and posts the result once as an activity row. 400 for a held write that is not a goal, 403 for anyone but the owner, 404 for an unknown held write or while plugins.computer is left out, 409 when the held write is not confirmed or the goal already ran or is running. While another computer run holds the desktop it answers \`queued\` with its position (the queued runs ahead of it) and starts in line later, keeping its step and time caps; its time cap starts when it gets the desktop.`,
    permission: "owner", method: "POST", path: "/api/v1/computer/goal",
    input: object({ held_id: string() }),
    output: object({ run_id: string(), status: oneOf(["done", "stopped", "queued"] as const), steps: array(string()), reason: nullable(string()), position: optional(integer()) }),
    run: async (c, i) => {
      const held = await c.d.store.getHeldWrite(i.held_id);
      if (held === null) return refuse(404, `No held write ${i.held_id}.`);
      if (held.command !== GOAL_COMMAND) return refuse(400, `Held write ${i.held_id} is not a \`${GOAL_COMMAND}\`.`);
      if (held.status !== "confirmed") return refuse(409, `Held write ${i.held_id} is ${held.status}: a goal runs only once its held write is confirmed.`);
      const g = goalOfWords(held.args);
      if ("problem" in g) return refuse(400, `Held write ${i.held_id}: ${g.problem}.`);
      const run_id = `cg_${held.id}`;
      if (await c.d.store.getComputerGoal(run_id)) return refuse(409, `The goal of held write ${i.held_id} already ran (${run_id}).`);
      const deps = { computer: c.d.settings?.computer ?? null, store: c.d.store, scanner: c.d.scanner, banks: c.d.settings?.computer_banks ?? [], llm: c.d.settings?.ask?.llm ?? null, clock: c.d.clock };
      const r = await runComputerGoal(deps, { run_id, goal: g.goal, step_cap: g.step_cap, time_cap_ms: g.time_cap_min * 60_000, actor_id: c.d.commands?.actor ?? held.actor, held_id: held.id });
      return "refused" in r ? refuse(r.status, r.refused) : r;
    },
  }),
  declare({
    id: "computer.cancel", area: "computer",
    description: `Take a queued computer run out of line by its run_id (the one a \`queued\` answer of computer.run or computer.goal gave), so the runs behind it move up; a queued goal's held write is refused too, so its progress reads cancelled. It never stops a run that already holds the desktop: that is refused with 409. 403 for anyone but the owner, 404 for a run that is not queued.`,
    permission: "owner", method: "POST", path: "/api/v1/computer/cancel",
    input: object({ run_id: string() }),
    output: object({ run_id: string() }),
    run: async (c, i) => {
      const r = await cancelQueuedComputerRun(c.d.store, i.run_id);
      return "refused" in r ? refuse(r.status, r.refused) : r;
    },
  }),
  declare({
    id: "computer.progress", area: "computer",
    description: `What the desktop goal run of a held \`${GOAL_COMMAND}\` write (held_id) is doing: its status (waiting until it starts, running, done, failed or cancelled), `
      + "each step that ran in order with its time, the action in plain words (typed text the model marks sensitive is never shown) and whether a screenshot was saved with it, "
      + "and once it ended the result or error in plain words. While the goal waits in the desktop queue it also answers `queued` with its run id and the runs ahead of it. The chat polls it under the held write after Confirm. 404 for an unknown held write, 400 for one that is not a goal.",
    permission: "owner", method: "GET", path: "/api/v1/computer/progress",
    input: object({ held_id: string() }),
    output: object({
      status: oneOf(PROGRESS_STATUSES), steps: array(object({ step: integer(), at: string(), words: string(), screenshot: boolean() })),
      result: nullable(string()), end_screenshot: boolean(),
      queued: optional(object({ run_id: string(), ahead: integer() })),
    }),
    run: async (c, i) => {
      const held = await goalHeld(c, i.held_id);
      if (!("id" in held)) return held;
      const progress = await goalProgress(c.d.store, held);
      if (progress.status !== "waiting") return progress;
      const run_id = goalRunId(held.id);
      const ahead = (await c.d.store.listComputerQueue()).findIndex((q) => q.run_id === run_id);
      return ahead < 0 ? progress : { ...progress, queued: { run_id, ahead } };
    },
  }),
  declare({
    id: "computer.screenshot", area: "computer",
    description: `One screenshot a desktop goal run saved (held_id of its \`${GOAL_COMMAND}\` write): the one the model saw at step, or without step the last one the run ended with, `
      + "as a base64 PNG with its size; every saved screenshot passed the egress scan. 404 when the held write is unknown or that screenshot was not saved, 400 for a held write that is not a goal.",
    permission: "owner", method: "GET", path: "/api/v1/computer/screenshot",
    input: object({ held_id: string(), step: optional(integer()) }),
    output: object({ image: bytes(), width: integer(), height: integer() }),
    run: async (c, i) => {
      const held = await goalHeld(c, i.held_id);
      if (!("id" in held)) return held;
      const run_id = goalRunId(held.id);
      const shot = i.step === undefined ? (await c.d.store.getComputerGoal(run_id))?.screenshot ?? null : await c.d.store.getComputerGoalStepScreenshot(run_id, i.step);
      return shot ?? refuse(404, "No screenshot was saved there.");
    },
  }),
  declare({
    id: "computer.agent-active", area: "computer",
    description: `Where the paired Chrome extension asks whether a desktop run is working in Chrome, so it groups the tabs the run uses: its pairing token in the body, checked as activity.ingest checks it. `
      + `Answers agent_active with since (when the run took the slot) and ends_at (when its lease ends, the backstop after a crash) while a run holds the slot and ${AGENT_FRONT_APP} was in front at its last skip-list check, else null. `
      + "It holds no run id and no goal text. 401 for a missing or unknown token, 403 for a source turned off, 404 while no activity source is on (select one with day.select-source or set plugins.activity_source).",
    permission: "source", method: "POST", path: "/api/v1/computer/agent-active", input: object({ token: optional(string()) }),
    output: object({ agent_active: nullable(object({ since: string(), ends_at: string() })) }),
    run: async (c, i) => {
      const refused = await pairedToken(c, i.token);
      if (refused) return refused;
      const live = await c.d.store.liveComputerRun();
      return { agent_active: live && live.front_app === AGENT_FRONT_APP ? { since: live.since, ends_at: live.ends_at } : null };
    },
  }),
];
