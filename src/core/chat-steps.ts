// The steps of a chat turn as the owner reads them (design 04-chat-agent): one per tool call, with a plain label the
// server writes from the tool's name and result. No tool, feature or field name leaves this file in a label.

import { isRecord } from "../shared/is-record.js";

/** One tool call of a turn: its id, label, state, time in milliseconds and, when it failed, the tool's own error text. */
export interface AgentStep { id: string; label: string; state: "running" | "done" | "failed"; ms: number; error?: string }

/** What a feature area's rows are called, by the first word of the feature's id. */
const AREAS: Record<string, { one: string; many: string }> = {
  items: { one: "work item", many: "work items" },
  suggestions: { one: "suggestion", many: "suggestions" },
  rules: { one: "rule", many: "rules" },
  plugins: { one: "plugin", many: "plugins" },
  runs: { one: "run", many: "runs" },
  chats: { one: "chat", many: "chats" },
};

/** Reads whose label is a fixed phrase, by tool name. */
const FIXED: Record<string, { running: string; done: string }> = {
  list_areas: { running: "Reading the feature map", done: "Read the feature map" },
  list_features: { running: "Reading the feature map", done: "Read the feature map" },
  get_feature: { running: "Reading the feature map", done: "Read the feature map" },
  get_feature_schema: { running: "Reading the feature map", done: "Read the feature map" },
  context_search: { running: "Searching your notes", done: "Searched your notes" },
  context_read: { running: "Reading a note", done: "Read a note" },
  add_task: { running: "Adding a task", done: "Added a task" },
  build_change: { running: "Starting a change", done: "Started a change" },
  revise_build: { running: "Revising a change", done: "Revised a change" },
  plugins_import: { running: "Importing plugins", done: "Imported plugins" },
  suggestion_answer: { running: "Answering a suggestion", done: "Answered a suggestion" },
  computer_goal: { running: "Preparing a computer task", done: "Prepared a computer task" },
  appearance_set: { running: "Changing the look", done: "Changed the look" },
  remember_rule: { running: "Noting a rule", done: "Noted a rule" },
  call_write: { running: "Preparing a change", done: "Prepared a change" },
};

const GENERIC = { running: "Using a tool", done: "Used a tool" };

/** The first list in a read's answer, the rows it holds. */
const rowsOf = (content: unknown): number | null => {
  if (Array.isArray(content)) return content.length;
  if (!isRecord(content)) return null;
  const list = Object.values(content).find(Array.isArray);
  return list === undefined ? null : list.length;
};

const featureOf = (args: string): string | null => {
  try {
    const a: unknown = args.trim() === "" ? {} : JSON.parse(args);
    return isRecord(a) && typeof a.id === "string" ? a.id : null;
  } catch {
    return null;
  }
};

/**
 * A step's plain label: the tool's name and arguments say what it did, its result (when it has one) how much. A tool
 * this file does not know reads "Used a tool". `result` is the tool's content, absent while the call runs.
 */
export function stepLabel(call: { name: string; arguments: string }, result?: unknown): string {
  const running = result === undefined;
  if (call.name === "call_feature") {
    const area = AREAS[(featureOf(call.arguments) ?? "").split(".")[0]!];
    if (featureOf(call.arguments)?.startsWith("settings.")) return running ? "Reading Settings" : "Read Settings";
    if (!area) return running ? "Reading your data" : "Read your data";
    const n = running ? null : rowsOf(result);
    if (running || n === null) return `${running ? "Reading" : "Read"} ${area.many}`;
    return `Read ${n} ${n === 1 ? area.one : area.many}`;
  }
  const fixed = FIXED[call.name] ?? GENERIC;
  return running ? fixed.running : fixed.done;
}

/** A failed step's label in words: what it was doing, then that it failed. The tool's own error goes beside it, never in it. */
export const failedLabel = (call: { name: string; arguments: string }): string => `${stepLabel(call)} failed`;

/** The error text of a tool result as `runTool` writes it (`{ error }`), absent for an answer. */
export function errorOf(raw: string): string | undefined {
  try {
    const v: unknown = JSON.parse(raw);
    return isRecord(v) && typeof v.error === "string" ? v.error : undefined;
  } catch {
    return undefined;
  }
}
