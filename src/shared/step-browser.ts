// The recorded steps an accepted suggestion runs (design 08-schedules-actions, phase 1 of local-task-tk_e51d0a15), as
// the controller holds them: the routines unit reads them from a suggestion's text, stores them and posts the confirm card, the
// held-writes command saves them as a task, and the automation capability (src/api/capabilities/
// automation.ts) hands them to the run (src/core/automation-run.ts). Also the browser that plays them back
// (`StepBrowser`, docs/plugins/step-browser.md): optional, no default; with none selected, Confirm stops with the reason
// and runs nothing. Core launches no browser: Confirm checks every step first, queues the run as one pending run, then
// hands the plugin that run's ID, the checked steps and their values; the steps run in the owner's own Chrome.
// A step never holds typed text: an input or select needs a value the owner gives when asked.

/** A recorded step's action, as the store's FlowAction (src/interfaces/factory-store.ts) names it. */
export type StepAction = "click" | "input" | "submit" | "select";

/** One recorded step, in the order it was recorded. */
export interface AutomationStep {
  action: StepAction;
  role: string;
  name: string;
  url: string;
}

export interface StepBrowser {
  /**
   * Hands pending run `run_id` (already queued, see PendingRunStore) to the browser with its checked `steps`, in
   * order, and `values`, the owner's values by step number (from 1): `claimed` true when a source claimed the run.
   */
  run(r: { run_id: string; steps: readonly AutomationStep[]; values: readonly { step: number; value: string }[]; signal?: AbortSignal }): Promise<{ claimed: boolean }>;
}

/** The held write's command an accepted suggestion's steps are stored under, one JSON step per argument. */
export const AUTOMATION_COMMAND = "automation run";
/** The one capability the confirm card's buttons call: confirm (run), save_task, save_schedule or cancel. */
export const AUTOMATION_CAPABILITY = "automation.run";

/** One step as a line: `<n>. <action> <role> "<name>" on <url>`, numbered from 1. */
export const stepLine = (s: AutomationStep, i: number): string => `${i + 1}. ${s.action} ${s.role}${s.name ? ` "${s.name}"` : ""} on ${s.url}`;

/**
 * A step line as the suggest run writes it (`<n>. [<time>] <action> <role> ["<name>"] on <url>`, the shape stepLine
 * writes) back to a step, else null.
 */
const LINE = /^\s*\d+\.\s+(?:\S+\s+)?(click|input|submit|select)\s+(\S+)(?:\s+"([^"]*)")?\s+on\s+(https?:\/\/\S+)\s*$/;

/** The recorded steps a suggestion's text lists, in its order; none when it lists none. */
export function stepsOfText(text: string): AutomationStep[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const m = LINE.exec(line);
    return m ? [{ action: m[1] as StepAction, role: m[2]!, name: m[3] ?? "", url: m[4]! }] : [];
  });
}

const ACTIONS: readonly string[] = ["click", "input", "submit", "select"];

/** The steps a held write's arguments hold (one JSON step each); a bad argument is left out. */
export function stepsOfArgs(args: readonly string[]): AutomationStep[] {
  return args.flatMap((a) => {
    try {
      const s = JSON.parse(a) as Partial<Record<keyof AutomationStep, unknown>>;
      return typeof s.action === "string" && ACTIONS.includes(s.action) && typeof s.url === "string"
        ? [{ action: s.action as StepAction, role: String(s.role ?? ""), name: String(s.name ?? ""), url: s.url }]
        : [];
    } catch {
      return [];
    }
  });
}

/** A chat button: the capability it calls and its input (headless first: the dashboard, chat and CLI call the same). */
export interface AutomationButton {
  label: string;
  capability: string;
  input: Record<string, unknown>;
}

/** One post to the owner's chat, stored once per `key`; `screenshot`: a PNG of the end page, base64. */
export interface AutomationPost {
  key: string;
  text: string;
  buttons: readonly AutomationButton[];
  screenshot?: { mime: "image/png"; base64: string };
}

/** The owner's chat as the automation posts to it: `created` false when `key` was posted already; throws while down. */
export interface AutomationChat {
  post(p: AutomationPost): Promise<{ created: boolean }>;
}

/** The chat before the owner's chat channel exists (wi_805e builds it): down, so a post throws. */
export const NO_AUTOMATION_CHAT: AutomationChat = {
  post: async () => {
    throw new Error("no owner chat channel is set up yet");
  },
};

/**
 * The one confirm card an accepted suggestion posts (keyed on its held write, so a second post adds none): its title,
 * the stored steps in order, and four buttons on automation.run: Confirm (runs them), Save as task, Save as schedule, Cancel.
 */
export function confirmCard(held: { id: string; args: readonly string[] }, title: string): AutomationPost {
  const steps = stepsOfArgs(held.args);
  const button = (label: string, answer: string): AutomationButton => ({ label, capability: AUTOMATION_CAPABILITY, input: { id: held.id, answer } });
  return {
    key: `automation:${held.id}:card`,
    text: [`${title}`, `Confirm runs these ${steps.length} steps in a throwaway browser profile, never yours. Nothing runs until you confirm.`, ...steps.map(stepLine)].join("\n"),
    buttons: [button("Confirm", "confirm"), button("Save as task", "save_task"), button("Save as schedule", "save_schedule"), button("Cancel", "cancel")],
  };
}

/** The plain words of held write `held`'s steps, with no quick-add token: `Run the <n> recorded steps on <first step's host>`. */
function automationWords(steps: readonly AutomationStep[]): string {
  let host = "the recorded pages";
  try {
    host = new URL(steps[0]?.url ?? "").host || host;
  } catch {
    // no first step, or not a URL: the plain words stay
  }
  return `Run the ${steps.length} recorded steps on ${host}`;
}

/** The cadence Save as schedule stores: daily at 09:00 in the machine's zone (design 08-schedules-actions). */
export const AUTOMATION_CADENCE = { kind: "daily", spec: "09:00" } as const;

/**
 * The schedule Save as schedule stores for held write `held` (action `automation`): ID `automation-<held write id>`, so
 * a second save stores none; the plain words of its steps as its title; the steps, in order, as its settings.
 */
export function automationSchedule(held: { id: string; args: readonly string[] }): { id: string; title: string; steps: AutomationStep[] } {
  const steps = stepsOfArgs(held.args);
  return { id: `automation-${held.id}`, title: automationWords(steps), steps };
}

/**
 * The task Save as task stores for held write `held` (tasks.create, then tasks.body): an ID from the held write's, so a
 * second save adds no second task; plain words with no quick-add token (the first step's host); the steps as its body.
 */
export function automationTask(held: { id: string; args: readonly string[] }): { id: string; words: string; body: string } {
  const steps = stepsOfArgs(held.args);
  return { id: `tk_${held.id.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 67), words: automationWords(steps), body: steps.map(stepLine).join("\n") };
}
