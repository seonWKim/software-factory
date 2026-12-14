// The chat's write tools as one list (design 04-chat-agent): each entry makes its tool from the turn's context, or null
// when the turn cannot offer it, and carries the phase its calls run in and its line in the reply. The turn loop and
// toolPhase name no tool.
// @companion-of src/core/chat-*.ts: one line here for a new chat write tool

import type { ChatTurnPhase, FactoryStore, NewChatMessage } from "../interfaces/factory-store.js";
import type { LLMMessage } from "../shared/llm-provider.js";
import { CHAT_PLUGINS_IMPORT, CHAT_REMEMBER, CHAT_SUGGESTION_ANSWER } from "./authorize.js";
import {
  CHAT_ACTOR, type AddTaskTool, type CallWriteTool, type ChatGateStore, type ChatWriteTool, type OpenWork, addTaskTool, callWriteTool, canAddTask, canGate, pluginsImportTool, suggestionAnswerTool,
} from "./chat-agent-tools.js";
import type { ChatDeps } from "./chat-agent.js";
import { appearanceSetTool } from "./chat-appearance.js";
import { buildChangeTool, buildNowTool, openBuild, reviseBuildTool } from "./chat-build.js";
import { computerGoalTool } from "./chat-computer-goal.js";
import { rememberRuleTool } from "./chat-memory.js";
import type { Added } from "./chat-reply.js";

/** What an entry makes its tool from: the turn's deps and ids, the history before the turn, the turn's messages so far. */
export interface WriteToolContext {
  d: ChatDeps;
  turn_id: string;
  session_id: string;
  /** The session's history before this turn. */
  before: LLMMessage[];
  turn: readonly NewChatMessage[];
  /** How many calls of `name` the turn already made (a resumed turn's keys start after them). */
  made(name: string): number;
  /** The item or task a resumed turn's earlier steps added, null when none. */
  resumed: Added | null;
}

export interface ChatWriteEntry {
  /** The phase a call to this tool runs in. */
  phase: ChatTurnPhase;
  /** The tool, or null when the turn cannot offer it. */
  make(ctx: WriteToolContext): ChatWriteTool | null | Promise<ChatWriteTool | null>;
  /** Its line in the reply: the item it added, built or revised (the tool is null when this turn did not offer it). */
  added?(tool: ChatWriteTool | null, resumed: Added | null): Added | null;
  /** Its refusal lines, which the reply shows when the model's text does not. */
  refused?(tool: ChatWriteTool): string[];
  /** The open work it named instead of adding, which the reply shows as "Already open" lines. */
  open?(tool: ChatWriteTool): readonly OpenWork[];
}

const gate = <S extends object>(ctx: WriteToolContext, store: S) => ({ store, scanner: ctx.d.scanner, now: () => ctx.d.clock.now() });
/** The gate's store when the turn may write, else null. */
const gated = (ctx: WriteToolContext) => (canGate(ctx.d.store) ? ctx.d.store : null);

/** The write tools, in the order the model's tool list shows them. */
export const CHAT_WRITE_TOOLS: readonly ChatWriteEntry[] = [
  {
    phase: "adding_task",
    make: (c) => (canAddTask(c.d.store) ? addTaskTool(gate(c, c.d.store), c.turn_id, (c.turn[0]?.images ?? []).map((i) => i.id), c.d.writes && ((id, input) => c.d.writes!.call(id, input))) : null),
    added: (t) => (t as AddTaskTool | null)?.added() ?? null,
    open: (t) => (t as AddTaskTool).open(),
  },
  { phase: "reading", make: (c) => { const s = gated(c); return c.d.plugins && s ? pluginsImportTool(gate(c, s), c.d.plugins, c.turn_id, c.made(CHAT_PLUGINS_IMPORT.tool)) : null; } },
  { phase: "reading", make: (c) => { const s = gated(c); return c.d.suggestions && s ? suggestionAnswerTool(gate(c, s), c.d.suggestions, c.turn_id, c.made(CHAT_SUGGESTION_ANSWER.tool)) : null; } },
  { phase: "reading", make: (c) => { const s = gated(c); return s ? computerGoalTool(gate(c, s), c.turn_id) : null; } },
  { phase: "reading", make: (c) => { const s = gated(c); return c.d.appearance && s ? appearanceSetTool(gate(c, s), c.d.appearance, c.turn_id) : null; } },
  {
    phase: "reading",
    make: (c) => { const s = gated(c); return c.d.writes && s ? callWriteTool(gate(c, s), c.d.writes, c.turn_id) : null; },
    refused: (t) => (t as CallWriteTool).refused(),
  },
  { phase: "reading", make: (c) => { const s = gated(c); return c.d.writes && s ? buildNowTool(gate(c, s), c.d.writes, c.turn_id) : null; } },
  { phase: "reading", make: (c) => { const s = gated(c); return c.d.remember && s ? rememberRuleTool(gate(c, s), c.d.remember, c.turn_id, c.made(CHAT_REMEMBER.tool)) : null; } },
  {
    phase: "adding_task",
    make: (c) => {
      const s = gated(c);
      return c.d.project && s && "createWorkItem" in s ? buildChangeTool(gate(c, s as ChatGateStore & Pick<FactoryStore, "createWorkItem">), c.turn_id, c.d.project, c.d.writes?.owner ?? CHAT_ACTOR) : null;
    },
    // This turn's build, or the one a resumed turn's earlier steps started.
    added: (t, resumed) => {
      const started = (t as ReturnType<typeof buildChangeTool> | null)?.built() ?? (resumed?.built ? resumed : null);
      return started && { ...started, built: true as const };
    },
  },
  {
    phase: "adding_task",
    make: async (c) => {
      const s = gated(c);
      const open = s && c.d.writes ? await openBuild(c.d.store, c.session_id, c.before) : null;
      return open !== null && c.d.writes && s ? reviseBuildTool(gate(c, s), c.d.writes, c.turn_id, open) : null;
    },
    added: (t) => (t as ReturnType<typeof reviseBuildTool> | null)?.revised() ?? null,
  },
];

/** The tools the turn offers, in list order, each with its entry. */
export async function makeWriteTools(ctx: WriteToolContext): Promise<{ entry: ChatWriteEntry; tool: ChatWriteTool | null }[]> {
  const made: { entry: ChatWriteEntry; tool: ChatWriteTool | null }[] = [];
  for (const entry of CHAT_WRITE_TOOLS) made.push({ entry, tool: await entry.make(ctx) });
  return made;
}

/** The reply's added-item line: the last entry with one first (revise_build, then build_change, then add_task), else the resumed turn's item. */
export function addedLine(made: readonly { entry: ChatWriteEntry; tool: ChatWriteTool | null }[], resumed: Added | null): Added | null {
  for (const { entry, tool } of [...made].reverse()) {
    const a = entry.added?.(tool, resumed) ?? null;
    if (a) return a;
  }
  return resumed;
}

/** The item a build_change started this turn (or an earlier step of a resumed one), null when none. */
export function builtIn(made: readonly { entry: ChatWriteEntry; tool: ChatWriteTool | null }[], resumed: Added | null): Added | null {
  return made.map(({ entry, tool }) => entry.added?.(tool, resumed) ?? null).find((a) => a?.built && !a.revised) ?? null;
}

/** Every refusal line of the turn's offered tools. */
export const refusedLines = (made: readonly { entry: ChatWriteEntry; tool: ChatWriteTool | null }[]): string[] => made.flatMap(({ entry, tool }) => (tool && entry.refused ? entry.refused(tool) : []));

/** Every open-work candidate the turn's offered tools named instead of adding. */
export const openLines = (made: readonly { entry: ChatWriteEntry; tool: ChatWriteTool | null }[]): OpenWork[] => made.flatMap(({ entry, tool }) => (tool && entry.open ? [...entry.open(tool)] : []));
