// The automation capability (design 08-schedules-actions, phase 1 of local-task-tk_e51d0a15): automation.run is the
// owner's answer to an accepted suggestion's confirm card, the one capability its four buttons call (headless first:
// the chat, the dashboard and the CLI call the same). confirm runs the stored steps (src/core/automation-run.ts) in a
// step browser on a throwaway profile, through the browse guards and the egress scanner, and posts the result once with
// the end page's screenshot; save_task saves them as one task (tasks.create, then tasks.body); save_schedule stores one
// schedule of action automation (the store's addSchedule, phase 2), whose occurrences post the card again; cancel runs nothing.
// The step browser, the chat and the profile folder come from a wiring: the declared one builds the step browser this
// process selected (`plugins.step_browser`, installed by compose.ts at startup through selectStepBrowser); with the key
// left out it selects none, so Confirm stops with the reason and runs nothing.
// automation.pending (phase 1 of 2 of local-task-tk_a3f9780f) is where a paired source polls for the next confirmed run:
// permission source, the same pairing-token check as activity.steps (activity.ts pairedSource), after server.ts's
// localhost Host check; it claims the oldest pending run for the token's source. Nothing enqueues a run until phase 2.
// Everything but the registry, the schema and activity.ts's checks is imported inside the run, so scripts/gen-api.mjs never loads it.

import type { AutomationAnswer, ThrowawayProfile } from "../../core/automation-run.js";
import type { UserId } from "../../core/types.js";
import type { AutomationChat, StepBrowser } from "../../interfaces/step-browser.js";
import type { Loaded } from "../../load-config.js";
import type { BaseContext } from "../../plugin-api.js";
import { type Declared, declare, refuse } from "../registry.js";
import { array, boolean, integer, nullable, object, oneOf, optional, string } from "../schema.js";
import { ACTIONS, NO_SOURCE, pairedSource } from "./activity.js";

/** Where a run's step browser, chat and profile folder come from. */
export interface AutomationWiring {
  /** The selected step browser, built on Confirm only; null when none is selected. */
  browser(): Promise<StepBrowser | null>;
  chat(): Promise<AutomationChat>;
  profile(): Promise<ThrowawayProfile>;
}

/** A new empty folder under the OS temp folder, removed after the run: never the owner's browser profile. */
async function tempProfile(): Promise<ThrowawayProfile> {
  const [{ mkdtemp, rm }, { tmpdir }, { join }] = await Promise.all([import("node:fs/promises"), import("node:os"), import("node:path")]);
  const dir = await mkdtemp(join(tmpdir(), "sf-step-browser-"));
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}

/**
 * The step browser `plugins.step_browser` selects, built on Confirm only; null while the key is left out. Set once per
 * process at startup by compose.ts from the loaded config file, so every process on one config selects the same one:
 * configuration, not state another worker needs.
 */
let selected: (() => Promise<StepBrowser>) | null = null;

/** Installs this process's `plugins.step_browser` selection (compose.ts buildUiParts): built from the registry on Confirm, none when the key is left out. */
export function selectStepBrowser(loaded: Pick<Loaded, "registry" | "plugins">, base: BaseContext): void {
  const name = loaded.plugins.step_browser;
  selected = name === undefined ? null : async () => (await import("../../plugins.js")).createPlugin(loaded.registry, "step_browser", name, base);
}

/** The declared wiring: the selected step browser (none by default), the owner's chat (down until it exists), a temp profile folder. */
export const SELECTED_WIRING: AutomationWiring = {
  browser: async () => (selected ? selected() : null),
  chat: async () => (await import("../../shared/step-browser.js")).NO_AUTOMATION_CHAT,
  profile: tempProfile,
};

const ANSWERS = ["confirm", "save_task", "save_schedule", "cancel"] as const satisfies readonly AutomationAnswer[];
const STATES = ["cancelled", "saved", "scheduled", "needs_values", "done", "stopped"] as const;
const PENDING_RUN = object({
  id: string(), held_id: string(), steps: array(object({ action: oneOf(ACTIONS), role: string(), name: string(), url: string() })),
  status: oneOf(["pending", "claimed", "done", "failed"] as const), reason: nullable(string()), created_at: string(),
  claimed_at: nullable(string()), claimed_by: nullable(string()), finished_at: nullable(string()),
});

/** automation.run on `wiring`; tests declare it on a fake step browser and chat. */
export function automationCapabilities(wiring: AutomationWiring): readonly Declared[] {
  return [
    declare({
      id: "automation.run", area: "automation",
      description: "Answer an accepted suggestion's confirm card (id: its held write): confirm runs exactly its stored steps, in order, in a step browser on a new throwaway profile, "
        + "each through the browse guards and the egress scanner, and posts the result once to the owner's chat with the end page's screenshot (done, or stopped at step N with the reason); "
        + "a step that types into a field needs a value in values (by step number, from 1), else the owner is asked and nothing runs; a secret is never typed. "
        + "save_task saves the steps as one task (tasks.create); save_schedule stores one schedule (ID automation-<id>, daily at 09:00 in the machine's zone) "
        + "whose each occurrence posts this card again for its own Confirm; cancel runs nothing. 404 for an unknown id, 409 when already answered or when no step browser is selected (plugins.step_browser), 503 with no acting user.",
      permission: "owner", method: "POST", path: "/api/v1/automation/:id/run",
      input: object({ id: string(), answer: oneOf(ANSWERS), values: optional(array(object({ step: integer(), value: string() }))) }),
      output: object({
        state: oneOf(STATES), ran: optional(integer()), step: optional(integer()), reason: optional(string()), steps: optional(array(integer())),
        task_id: optional(string()), schedule_id: optional(string()), posted: optional(boolean()),
      }),
      run: async (c, i) => {
        const actor = c.d.commands?.actor as UserId | undefined;
        if (!actor) return refuse(503, "No acting user: set ui.user_id, or open the dashboard on this machine.");
        const [{ answerAutomation }, { AUTOMATION_CADENCE, automationSchedule, stepsOfArgs }, { saveAutomationTask }, { callWrite }, { addSchedule }, { machineZone }] = await Promise.all([
          import("../../core/automation-run.js"), import("../../shared/step-browser.js"), import("../../controller/units/commands/held-writes.js"), import("../registry.js"),
          import("../../core/schedule.js"), import("../../core/schedule-draft.js"),
        ]);
        const deps = { store: c.d.store, scanner: c.d.scanner, clock: c.d.clock };
        const call = async (capability: string, input: unknown) => callWrite((await import("../index.js")).REGISTRY, deps, capability, input, actor);
        const saveSchedule = async (held: { id: string; args: readonly string[] }) => {
          const s = automationSchedule(held);
          const out = await addSchedule(c.d.store, { id: s.id, title: s.title, zone: machineZone(), created_by: actor, cadence: AUTOMATION_CADENCE, action: { kind: "automation", settings: { steps: s.steps } } }, c.d.clock.now());
          return out.ok ? { schedule_id: out.schedule.id } : { refuse: out.problem };
        };
        const out = await answerAutomation(
          { store: c.d.store, scanner: c.d.scanner, chat: await wiring.chat(), browser: wiring.browser, profile: wiring.profile, steps: stepsOfArgs, saveTask: (held) => saveAutomationTask(call, held), saveSchedule },
          { id: i.id, answer: i.answer, ...(i.values && { values: i.values }) },
        );
        if (out.state === "refused") return refuse(out.status, out.reason);
        return out;
      },
    }),
    declare({
      id: "automation.pending", area: "automation",
      description: "Where a paired activity source polls for the next confirmed automation run: its pairing token claims the oldest pending run for its source, once, "
        + "and answers it with its steps (null when none is pending). 401 for a missing or unknown token, 403 for a source turned off, 404 while plugins.activity_source is left out.",
      permission: "source", method: "POST", path: "/api/v1/automation/pending", input: object({ token: optional(string()) }),
      output: object({ run: nullable(PENDING_RUN) }),
      run: async (c, i) => {
        if (!c.d.activity?.source) return refuse(404, NO_SOURCE);
        const source = await pairedSource(c, i.token);
        if (typeof source !== "string") return source;
        return { run: await c.d.store.claimPendingRun(source) };
      },
    }),
  ];
}

export const AUTOMATION: readonly Declared[] = automationCapabilities(SELECTED_WIRING);
