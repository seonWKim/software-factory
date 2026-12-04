// The recorded steps an accepted suggestion runs (design 08-schedules-actions, phase 1 of local-task-tk_e51d0a15): the
// shared shape the routines unit stores, the confirm card lists, the run module runs and the step browser plays back.
// A step is what the owner's browser recorded on an opted-in host (controller_flow_steps, design 08-activity): the page
// `url`, the `action`, the control's `role` and `name`. It never holds typed text, so an input or select needs a value
// the owner gives when asked. Also the owner's chat as the automation posts to it.

/** A recorded step's action, as the store's FlowAction (src/interfaces/factory-store.ts) names it. */
export type StepAction = "click" | "input" | "submit" | "select";

/** One recorded step, in the order it was recorded. */
export interface AutomationStep {
  action: StepAction;
  role: string;
  name: string;
  url: string;
}

/** The held write's command an accepted suggestion's steps are stored under, one JSON step per argument. */
export const AUTOMATION_COMMAND = "automation run";

/** The words a secret field's role or name holds: such a step is never typed, whatever value is given. */
const SECRET_FIELD = /pass(word|code|phrase)?|secret|token|api[ _-]?key|\botp\b|one[ -]?time|\bpin\b|\bcvc\b|\bcvv\b|card ?number|security code|2fa|mfa/i;

/** Whether `s` types into a field: an input or a select takes a value that was not recorded. */
export const needsValue = (s: AutomationStep): boolean => s.action === "input" || s.action === "select";

/** Whether `s` asks for a secret, which is never typed. */
export const asksSecret = (s: AutomationStep): boolean => needsValue(s) && SECRET_FIELD.test(`${s.role} ${s.name}`);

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

/** The steps a held write's arguments hold (one JSON step each); a bad argument is left out. */
export function stepsOfArgs(args: readonly string[]): AutomationStep[] {
  return args.flatMap((a) => {
    try {
      const s = JSON.parse(a) as Partial<AutomationStep>;
      return typeof s.action === "string" && typeof s.url === "string" ? [{ action: s.action, role: String(s.role ?? ""), name: String(s.name ?? ""), url: s.url }] : [];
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
