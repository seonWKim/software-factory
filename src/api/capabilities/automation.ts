// The automation capability (design 08-schedules-actions, phase 1 of local-task-tk_e51d0a15): automation.run is the
// owner's answer to an accepted suggestion's confirm card, the one capability its three buttons call (headless first:
// the chat, the dashboard and the CLI call the same). confirm runs the stored steps (src/core/automation-run.ts) in a
// step browser on a throwaway profile, through the browse guards and the egress scanner, and posts the result once with
// the end page's screenshot; save_task saves them as one task (tasks.create, then tasks.body); cancel runs nothing.
// The step browser, the chat and the profile folder come from a wiring: the declared one builds the step browser this
// process selected (`plugins.step_browser`, installed by compose.ts at startup through selectStepBrowser); with the key
// left out it selects none, so Confirm stops with the reason and runs nothing.
// Everything but the registry and the schema is imported inside the run, so scripts/gen-api.mjs never loads it.

import type { AutomationAnswer, ThrowawayProfile } from "../../core/automation-run.js";
import type { UserId } from "../../core/types.js";
import type { AutomationChat, StepBrowser } from "../../interfaces/step-browser.js";
import type { Loaded } from "../../load-config.js";
import type { BaseContext } from "../../plugin-api.js";
import { type Declared, declare, refuse } from "../registry.js";
import { array, boolean, integer, object, oneOf, optional, string } from "../schema.js";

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

const ANSWERS = ["confirm", "save_task", "cancel"] as const satisfies readonly AutomationAnswer[];
const STATES = ["cancelled", "saved", "needs_values", "done", "stopped"] as const;

/** automation.run on `wiring`; tests declare it on a fake step browser and chat. */
export function automationCapabilities(wiring: AutomationWiring): readonly Declared[] {
  return [
    declare({
      id: "automation.run", area: "automation",
      description: "Answer an accepted suggestion's confirm card (id: its held write): confirm runs exactly its stored steps, in order, in a step browser on a new throwaway profile, "
        + "each through the browse guards and the egress scanner, and posts the result once to the owner's chat with the end page's screenshot (done, or stopped at step N with the reason); "
        + "a step that types into a field needs a value in values (by step number, from 1), else the owner is asked and nothing runs; a secret is never typed. "
        + "save_task saves the steps as one task (tasks.create); cancel runs nothing. 404 for an unknown id, 409 when already answered or when no step browser is selected (plugins.step_browser), 503 with no acting user.",
      permission: "owner", method: "POST", path: "/api/v1/automation/:id/run",
      input: object({ id: string(), answer: oneOf(ANSWERS), values: optional(array(object({ step: integer(), value: string() }))) }),
      output: object({
        state: oneOf(STATES), ran: optional(integer()), step: optional(integer()), reason: optional(string()), steps: optional(array(integer())),
        task_id: optional(string()), posted: optional(boolean()),
      }),
      run: async (c, i) => {
        const actor = c.d.commands?.actor as UserId | undefined;
        if (!actor) return refuse(503, "No acting user: set ui.user_id, or open the dashboard on this machine.");
        const [{ answerAutomation }, { stepsOfArgs }, { saveAutomationTask }, { callWrite }] = await Promise.all([
          import("../../core/automation-run.js"), import("../../shared/step-browser.js"), import("../../controller/units/commands/held-writes.js"), import("../registry.js"),
        ]);
        const deps = { store: c.d.store, scanner: c.d.scanner, clock: c.d.clock };
        const call = async (capability: string, input: unknown) => callWrite((await import("../index.js")).REGISTRY, deps, capability, input, actor);
        const out = await answerAutomation(
          { store: c.d.store, scanner: c.d.scanner, chat: await wiring.chat(), browser: wiring.browser, profile: wiring.profile, steps: stepsOfArgs, saveTask: (held) => saveAutomationTask(call, held) },
          { id: i.id, answer: i.answer, ...(i.values && { values: i.values }) },
        );
        if (out.state === "refused") return refuse(out.status, out.reason);
        return out;
      },
    }),
  ];
}

export const AUTOMATION: readonly Declared[] = automationCapabilities(SELECTED_WIRING);
