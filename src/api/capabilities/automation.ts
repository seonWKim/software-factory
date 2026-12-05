// The automation capability (design 08-schedules-actions, phase 1 of local-task-tk_e51d0a15): automation.run is the
// owner's answer to an accepted suggestion's confirm card, the one capability its four buttons call (headless first:
// the chat, the dashboard and the CLI call the same). confirm checks every stored step (src/core/automation-run.ts:
// the browse guards, the secret rule, a value for each input or select, the egress scanner), queues the run as one
// pending run and hands it to the selected step browser, which runs it in the owner's own Chrome; save_task saves them
// as one task (tasks.create, then tasks.body); save_schedule stores one schedule of action automation (the store's
// addSchedule, phase 2), whose occurrences post the card again; cancel runs nothing.
// The step browser and the chat come from a wiring: the declared one builds the step browser this process selected
// (`plugins.step_browser`, installed by compose.ts at startup through selectStepBrowser, with the config's
// `plugins.activity_source`) and asks on each Confirm whether a source is on to claim the run (the one resolver,
// src/activity/selected-source.ts: the integrations entry, else that config name); with no step browser or no source
// on, Confirm stops with the reason and queues nothing.
// Everything but the registry and the schema is imported inside the run, so scripts/gen-api.mjs never loads it.

import type { AutomationAnswer } from "../../core/automation-run.js";
import type { UserId } from "../../shared/types.js";
import type { AutomationChat, StepBrowser } from "../../shared/step-browser.js";
import type { Loaded } from "../../load-config.js";
import type { Contexts } from "../../plugin-api.js";
import type { UiDeps } from "../../ui/deps.js";
import { type Declared, declare, refuse } from "../registry.js";
import { array, boolean, integer, object, oneOf, optional, string } from "../schema.js";

/** Where a run's step browser and chat come from, and whether an activity source is selected to claim the run. */
export interface AutomationWiring {
  /** The selected step browser, built on Confirm only; null when none is selected. */
  browser(): Promise<StepBrowser | null>;
  chat(): Promise<AutomationChat>;
  /** Whether an activity source is on for `d`'s settings, asked on each Confirm. */
  activitySource(d: UiDeps): boolean | Promise<boolean>;
}

/**
 * The step browser `plugins.step_browser` selects, built on Confirm only; null while the key is left out. Set once per
 * process at startup by compose.ts from the loaded config file, so every process on one config selects the same one:
 * configuration, not state another worker needs.
 */
let selected: (() => Promise<StepBrowser>) | null = null;
/** This process's `plugins.activity_source` (null when left out), set with the step browser: the resolver's fallback. */
let configuredSource: string | null = null;

/**
 * Installs this process's `plugins.step_browser` selection (compose.ts buildUiParts): built from the registry on
 * Confirm with `ctx` (the store and the clock), none when the key is left out; and keeps `plugins.activity_source`.
 */
export function selectStepBrowser(loaded: Pick<Loaded, "registry" | "plugins">, ctx: Contexts["step_browser"]): void {
  const name = loaded.plugins.step_browser;
  selected = name === undefined ? null : async () => (await import("../../plugins.js")).createPlugin(loaded.registry, "step_browser", name, ctx);
  configuredSource = loaded.plugins.activity_source ?? null;
}

/** The declared wiring: the selected step browser (none by default), the owner's chat (down until it exists), whether a source is on. */
export const SELECTED_WIRING: AutomationWiring = {
  browser: async () => (selected ? selected() : null),
  chat: async () => (await import("../../shared/step-browser.js")).NO_AUTOMATION_CHAT,
  activitySource: async (d) => (await (await import("../../activity/selected-source.js")).selectedActivitySource(d, configuredSource)) !== null,
};

const ANSWERS = ["confirm", "save_task", "save_schedule", "cancel"] as const satisfies readonly AutomationAnswer[];
const STATES = ["cancelled", "saved", "scheduled", "needs_values", "running"] as const;

/** automation.run on `wiring`; tests declare it on a fake step browser and chat. */
export function automationCapabilities(wiring: AutomationWiring): readonly Declared[] {
  return [
    declare({
      id: "automation.run", area: "automation",
      description: "Answer an accepted suggestion's confirm card (id: its held write): confirm first checks every stored step (the browse guards, the secret rule, a value for each input or select, the egress scanner); "
        + "a refused step answers 409 naming its step number and nothing is handed over. Then it queues the run as one pending run and hands its steps and values to the selected step browser, "
        + "which runs them in the owner's own Chrome: state running with run_id once a source claimed the run, else 409 with the reason; "
        + "a step that types into a field needs a value in values (by step number, from 1), else the owner is asked and nothing runs; a secret is never typed. "
        + "save_task saves the steps as one task (tasks.create); save_schedule stores one schedule (ID automation-<id>, daily at 09:00 in the machine's zone) "
        + "whose each occurrence posts this card again for its own Confirm; cancel runs nothing. 404 for an unknown id, 409 when already answered, or when no step browser (plugins.step_browser) or no activity source is on (day.select-source, or plugins.activity_source), 503 with no acting user.",
      permission: "owner", method: "POST", path: "/api/v1/automation/:id/run",
      input: object({ id: string(), answer: oneOf(ANSWERS), values: optional(array(object({ step: integer(), value: string() }))) }),
      output: object({
        state: oneOf(STATES), run_id: optional(string()), steps: optional(array(integer())),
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
          { store: c.d.store, scanner: c.d.scanner, chat: await wiring.chat(), browser: wiring.browser, activitySource: await wiring.activitySource(c.d), steps: stepsOfArgs, saveTask: (held) => saveAutomationTask(call, held), saveSchedule },
          { id: i.id, answer: i.answer, ...(i.values && { values: i.values }) },
        );
        if (out.state === "refused") return refuse(out.status, out.reason);
        return out;
      },
    }),
  ];
}

export const AUTOMATION: readonly Declared[] = automationCapabilities(SELECTED_WIRING);
