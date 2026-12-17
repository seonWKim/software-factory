// The setup capabilities' handlers (design 09-api-registry, the setup capabilities): setup.state lists the steps of
// `factory setup` with their declared questions and the done names of the progress record; setup.step runs one
// non-secret step with its answers by question id, through runSetupStep (src/cli/handlers/setup/guided.ts), the
// call `factory setup` makes for the same step. The secret steps stay in the terminal: setup.step refuses them, and
// nothing here reads a secret. Every runtime module is imported inside a call, so the static import graph of this
// route does not grow (the settings-api convention).

import type { CliWiring } from "../cli/command.js";
import type { GuidedState } from "../cli/handlers/setup/guided.js";
import type { SetupAnswers, SetupQuestion } from "../cli/handlers/setup/step.js";
import type { Loaded } from "../load-config.js";

/** What the handlers build a step's state from: the config as this process loads it, and the CLI wiring (its store builder is compose.ts buildStatsStore). */
export interface SetupParts {
  load(): Promise<Loaded>;
  wiring(): Promise<CliWiring>;
}

/** This process's parts: the config `factory` loads from the cwd (FACTORY_CONFIG and the code root as main.ts reads them). */
export const PROCESS_SETUP: SetupParts = {
  async load() {
    const [{ cliConfig, loadConfig }, { CODE_ROOT_ENV }] = await Promise.all([import("../load-config.js"), import("../shared/updater.js")]);
    const cwd = process.cwd();
    return loadConfig(cwd, { codeRoot: process.env[CODE_ROOT_ENV], configFile: cliConfig([], process.env, cwd).configFile });
  },
  wiring: async () => (await import("../cli-wiring.js")).buildCliWiring(),
};

/** A declared question as the API answers it: a yes/no question's options are `yes` and `no`; no check function. */
function questionView(q: SetupQuestion) {
  return {
    id: q.id, kind: q.kind, prompt: q.prompt, options: [...(q.options ?? (q.kind === "yesNo" ? ["yes", "no"] : []))], default: q.default,
    ...(q.when ? { when: { id: q.when.id, is: q.when.is } } : {}),
  };
}

const guided = () => import("../cli/handlers/setup/guided.js");
const progressOf = async (stateDir: string) => (await import("../cli/handlers/setup/progress.js")).readProgress(stateDir);

/** GET /api/v1/setup: every step of SETUP_STEPS in order, and the names the progress record holds as done. */
export async function readSetupState(parts: SetupParts = PROCESS_SETUP) {
  const [loaded, { SETUP_STEPS }] = await Promise.all([parts.load(), guided()]);
  return {
    steps: SETUP_STEPS.map((s) => ({ name: s.name, title: s.title, why: s.why, secret: s.secret === true, questions: (s.questions ?? []).map(questionView) })),
    done: (await progressOf(loaded.stateDir))?.done ?? [],
  };
}

/**
 * POST /api/v1/setup/step: runs the step `name` with `answers` (by question id; a question left out takes its
 * default). 400 for an unknown step, a secret one and an answer its question does not take. A ✓ step's name goes to
 * the progress record, with the GitHub answer, as `factory setup` writes it. `lines`: what the step printed.
 */
export async function runSetupStepCall(
  input: { name: string; answers?: Record<string, unknown> | undefined },
  parts: SetupParts = PROCESS_SETUP,
): Promise<{ status: 400; error: string } | { ok: boolean; line: string; stop: boolean; lines: string[]; done: string[] }> {
  const [{ SETUP_STEPS, recordDone, runSetupStep }, { SetupRefusal }] = await Promise.all([guided(), import("../cli/handlers/setup/step.js")]);
  const step = SETUP_STEPS.find((s) => s.name === input.name);
  if (!step) return { status: 400, error: `No setup step "${input.name}".` };
  if (step.secret) return { status: 400, error: `The ${step.title} step handles secrets: run it in a terminal with npm run setup.` };
  const [loaded, wiring] = await Promise.all([parts.load(), parts.wiring()]);
  const progress = await progressOf(loaded.stateDir);
  const s: GuidedState = {
    loaded, github: progress?.github ?? loaded.config.local_only !== true, rotate: [], ctx: { name: "setup", usage: "", wiring, load: parts.load },
  };
  const lines: string[] = [];
  try {
    const r = await runSetupStep(step.name, (input.answers ?? {}) as SetupAnswers, s, (line) => lines.push(...line.split("\n").filter((l) => l !== "")));
    const done = r.ok ? (await recordDone(loaded.stateDir, progress?.done ?? [], step.name, s.github)).done : (progress?.done ?? []);
    return { ok: r.ok, line: r.line, stop: r.stop === true, lines, done };
  } catch (err) {
    if (err instanceof SetupRefusal) return { status: 400, error: err.message };
    throw err;
  }
}
