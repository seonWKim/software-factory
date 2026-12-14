// The chat's computer_goal tool (design 05-computer-use): it holds one goal run per turn, the write `computer run`, its
// words the goal and its caps, held in every mode, full too; it never runs one. The owner's confirm of the held write runs it.

import type { ToolResult } from "../shared/tool-broker.js";
import { CHAT_COMPUTER_GOAL, authorizeWrite } from "./authorize.js";
import { CHAT_ACTOR, type ChatGateDeps, type ChatWriteTool, badArgs, stringArg } from "./chat-agent-tools.js";
import { isRecord } from "../shared/is-record.js";

/** A goal run's default caps (design 05-computer-use), as src/computer/computer-run.ts GOAL_STEP_CAP and GOAL_TIME_CAP_MIN. */
export const GOAL_DEFAULT_CAPS = { steps: 25, minutes: 10 } as const;

/** A cap of computer_goal's input: absent, its default; else a whole number of at least 1, or null. */
const capArg = (args: unknown, field: "steps" | "minutes"): number | null => {
  const v = isRecord(args) ? args[field] : undefined;
  if (v === undefined) return GOAL_DEFAULT_CAPS[field];
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null;
};

/**
 * computer_goal for the turn `turn_id`: authorizeWrite as the agent's `computer run` in a chat turn (chat_tool
 * computer_goal) keyed `cg_<turn_id>`, its words the goal, `--steps <n>` and `--minutes <n>` (defaults 25 and 10). The
 * gate holds it in every mode, so it answers the held write's `confirm <id>` and runs nothing; no input confirms it.
 * One goal per turn: a second call stores nothing and answers the goal already held.
 */
export function computerGoalTool(d: ChatGateDeps, turn_id: string): ChatWriteTool {
  let first: ToolResult | null = null;
  return {
    descriptor: {
      name: CHAT_COMPUTER_GOAL.tool,
      read_only: false,
      description: "Holds one goal for a computer run on the owner's desktop (such as `load the Chrome extension from ~/ext`), with its step and time caps, "
        + "for the owner's one Confirm: it never runs it. Once confirmed, the factory takes a screenshot, picks one action and repeats until done or a cap. One goal per turn.",
      input_schema: {
        type: "object",
        properties: {
          goal: { type: "string", description: "What the owner wants done on their desktop, in their words." },
          steps: { type: "integer", description: `The step cap; absent: ${GOAL_DEFAULT_CAPS.steps}.` },
          minutes: { type: "integer", description: `The time cap in minutes; absent: ${GOAL_DEFAULT_CAPS.minutes}.` },
        },
        required: ["goal"],
        additionalProperties: false,
      },
    },
    async call(args) {
      if (first) return { ok: true, content: { outcome: "already_held", message: "One goal per turn: the goal of this turn is already held, and nothing more was stored." } };
      const goal = stringArg(args, "goal");
      if (goal === null) return badArgs("goal");
      const steps = capArg(args, "steps"), minutes = capArg(args, "minutes");
      if (steps === null || minutes === null) return { ok: false, error_code: "bad_args", message: "steps and minutes must be whole numbers of at least 1" };
      const gate = await authorizeWrite(d, {
        command: CHAT_COMPUTER_GOAL.command, args: [goal, "--steps", String(steps), "--minutes", String(minutes)], actor: CHAT_ACTOR, origin: "agent", in_chat_turn: true,
        chat_tool: CHAT_COMPUTER_GOAL.tool, key: `cg_${turn_id}`,
      });
      if (gate.outcome === "refused") return { ok: false, error_code: gate.reason, message: gate.reply };
      if (gate.outcome !== "held") throw new Error("computer run must be held in every mode");
      first = { ok: true, content: { outcome: "held", held_write: gate.id, summary: goal, goal, steps, minutes, message: gate.reply } };
      return first;
    },
  };
}
