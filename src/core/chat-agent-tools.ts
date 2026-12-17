// The chat's tools (design 04-chat-agent): the chat's own ToolBroker, serving read-only tools only, the four
// feature-map read tools, call_feature and page_capture (pages.capture's picture, which call_feature refuses; only
// turnRunner's broker serves it, never the eval's), and the chat's four writes, add_task, plugins_import,
// suggestion_answer and computer_goal (chat-computer-goal.ts), which chatTurn
// calls itself (never through the broker). Each feature-map tool wraps the feature map (src/api/feature-map.ts, design
// 09-api-registry) through an injected reader, so the tools come from the registry's declarations and no list of
// factory tools is kept here. call_feature answers live data from any GET capability through an injected caller, cut
// to CALL_FEATURE_ROWS rows per list, to the asked fields, and to fewer rows over CALL_FEATURE_MAX_CHARS. core/ imports only core/ and interfaces/,
// so both are passed in: chat.send binds the reader to `readFeatureMap(registry, path)` and the caller to the
// registry's callCapability, the eval binds the caller to its fixture. A result may hold store text, so the chat scans
// every result (src/core/chat-agent.ts). add_task parses quick-add words as `factory task add` and tasks.create do and
// stores the task with the store's addTask under `tk_<turn id>`, so a turn sent again adds nothing new; it is the
// table's `task add` through authorizeWrite (design 08-permissions): held in ask_all, run in ask_irreversible and full.
// plugins_import takes the CLI's selection (items, sources, kinds, from, dry_run) and finds it through an injected
// PluginImport, which chat.send binds to src/import/import-plugins.ts chatPluginImport (core/ cannot import it); a dry
// run answers what it found and stores nothing; any other call is the table's `plugins import` through authorizeWrite,
// held in ask_all and ask_irreversible (it is not reversible) and run in full, and stores through plugins.import.
// suggestion_answer accepts or dismisses a suggestion by id, with an optional reason: the write `suggestions answer`
// through authorizeWrite as the owner's user ID, held in ask_all and ask_irreversible (an answer cannot be undone) and
// run in full through an injected caller, which chat.send binds to the registry's callWrite of suggestions.answer as
// the owner. A suggestion already answered keeps its first answer, and the result says so.
// call_write runs any POST capability by id and input through authorizeWrite with its declared reversible (design
// 04-chat-agent); CHAT_DENIED is refused in every mode. Run, chat.send's caller runs it as the owner; held, the confirm.
// A tool call that names a command of the command table (`task_done`, `merge`) is an agent write in a chat turn: the
// permission gate refuses it in every mode, and the owner types the command instead.

import type { EgressScanner } from "../shared/egress-scanner.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import type { ToolBroker, ToolCallContext, ToolDescriptor, ToolResult } from "../shared/tool-broker.js";
import type { RunId, UserId, WorkItemId } from "../shared/types.js";
import { CHAT_ADD_TASK, CHAT_CALL_WRITE, CHAT_PLUGINS_IMPORT, CHAT_SUGGESTION_ANSWER, authorizeWrite, permissionGate } from "./authorize.js";
import { COMMAND_TABLE, type TableCommand } from "../shared/command-table.js";
import { parseQuickAdd } from "./quick-add.js";
import { ProjectRefused, taskBody } from "./tasks.js";
import { isRecord } from "../shared/is-record.js";
import { SCREENSHOT_SIZES, SCREENSHOT_THEMES } from "../shared/screenshots.js";
import { CALL_FEATURE_MAX_CHARS, CALL_FEATURE_ROWS, trimResult } from "./trim-result.js";

/** The feature map's answer for a path under /api/v1/feature-map/ (readFeatureMap over a registry), else null. */
export type FeatureMapReader = (path: string) => { status: number; value: unknown } | null;

/**
 * A GET capability's answer for its id and input: 200 with its value, else a status with `{ error }`. chat.send binds
 * it to callCapability over the registry (src/api/registry.ts: only a GET runs, after its own input check), the eval
 * to its fixture.
 */
export type FeatureCaller = (id: string, input: Record<string, unknown>) => Promise<{ status: number; value: unknown }>;

/** A tool the chat's broker serves: read-only by type, and its call, run in this process. */
export interface ChatTool extends ToolDescriptor {
  read_only: true;
  call(args: unknown): Promise<ToolResult>;
}

/** The command a chat tool name stands for: its table name, or with `_` for each space (`task_done`); null for any other name. */
function chatToolCommand(name: string): TableCommand | null {
  return COMMAND_TABLE.find((c) => c.name === name || c.name.replaceAll(" ", "_") === name) ?? null;
}

/** The gate's answer to a chat tool call that names a command: refused, even in `full` (no mode lets an agent write from a chat turn but the chat's three writes, which chatTurn runs itself). */
function chatWriteRefusal(c: TableCommand): ToolResult | null {
  const gate = permissionGate({ mode: "full", reversible: c.reversible, origin: "agent", in_chat_turn: true });
  return gate.outcome === "refuse" ? { ok: false, error_code: gate.reason, message: `${c.name} is a command, and an agent runs no command from a chat turn. Type \`factory ${c.name}\` instead.` } : null;
}

/** The feature map's paths (src/api/feature-map.ts). */
const MAP = "/api/v1/feature-map/";

const NO_INPUT = { type: "object", properties: {}, additionalProperties: false };
const stringInput = (field: string, description: string) => ({
  type: "object", properties: { [field]: { type: "string", description } }, required: [field], additionalProperties: false,
});

export const badArgs = (field: string): ToolResult => ({ ok: false, error_code: "bad_args", message: `${field} must be a non-empty string` });
const notFound = (id: string): ToolResult => ({ ok: false, error_code: "not_found", message: `No feature ${id}.` });
/** The string `field` of `args`, or null when it is missing or empty. */
export const stringArg = (args: unknown, field: string): string | null => {
  const v = isRecord(args) ? args[field] : undefined;
  return typeof v === "string" && v.trim() !== "" ? v : null;
};

/** The four feature-map read tools: list_areas, list_features, get_feature, get_feature_schema. */
export function featureMapTools(read: FeatureMapReader): ChatTool[] {
  const value = (path: string): Record<string, unknown> | null => {
    const r = read(path);
    return r && r.status === 200 && isRecord(r.value) ? r.value : null;
  };
  const features = (): Record<string, unknown>[] => {
    const list = value(`${MAP}capabilities`)?.capabilities;
    return Array.isArray(list) ? list.filter(isRecord) : [];
  };
  return [
    {
      name: "list_areas",
      read_only: true,
      description: "Lists the factory's areas, each with the ids of its features.",
      input_schema: NO_INPUT,
      async call() {
        return { ok: true, content: { areas: value(`${MAP}areas`)?.areas ?? [] } };
      },
    },
    {
      name: "list_features",
      read_only: true,
      description: "Lists the features of one area: id, description, permission, method and path.",
      input_schema: stringInput("area", "The area's id, as list_areas gives it."),
      async call(args) {
        const area = stringArg(args, "area");
        if (area === null) return badArgs("area");
        return { ok: true, content: { area, features: features().filter((f) => f.area === area) } };
      },
    },
    {
      name: "get_feature",
      read_only: true,
      description: "Describes one feature: its area, description, permission, method and path.",
      input_schema: stringInput("id", "The feature's id, such as <area>.<name>."),
      async call(args) {
        const id = stringArg(args, "id");
        if (id === null) return badArgs("id");
        const feature = features().find((f) => f.id === id);
        return feature ? { ok: true, content: { feature } } : notFound(id);
      },
    },
    {
      name: "get_feature_schema",
      read_only: true,
      description: "Gives one feature's input and output JSON Schemas.",
      input_schema: stringInput("id", "The feature's id, such as <area>.<name>."),
      async call(args) {
        const id = stringArg(args, "id");
        if (id === null) return badArgs("id");
        const c = value(`${MAP}capabilities/${encodeURIComponent(id)}`)?.capability;
        return isRecord(c) ? { ok: true, content: { id, input: c.input, output: c.output } } : notFound(id);
      },
    },
  ];
}

/** A caller's status as the tool's error code. */
const callError = (status: number): string => (status === 404 ? "not_found" : status === 405 ? "not_get" : status === 400 ? "bad_input" : "refused");

/** call_feature: one GET capability's live answer, by id and input, trimmed; any refusal is `ok: false` with its text. `now` is the chat's clock. */
export function callFeatureTool(callFeature: FeatureCaller, now: () => Date): ChatTool {
  return {
    name: "call_feature",
    read_only: true,
    description: "Calls one GET feature by its id with its input, and answers its live data. "
      + `Each list in the answer keeps its first ${CALL_FEATURE_ROWS} rows, fewer when the answer is over ${CALL_FEATURE_MAX_CHARS} characters; \`trimmed\` names each cut list with the rows shown and its total. `
      + "Its times are the owner's local time, as of `read_at`: repeat them as they are. "
      + "Only GET features run: any other answers an error.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The feature's id, such as items.list." },
        input: { type: "object", description: "The feature's input, as get_feature_schema gives it; {} for none." },
        fields: { type: "array", items: { type: "string" }, description: 'The only keys to keep of each list row, such as ["id","title"]; every key when absent. Name them for a long list.' },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async call(args) {
      const id = stringArg(args, "id");
      if (id === null) return badArgs("id");
      const input = isRecord(args) ? (args.input ?? {}) : {};
      if (!isRecord(input)) return { ok: false, error_code: "bad_args", message: "input must be an object" };
      const fields = isRecord(args) ? (args.fields ?? []) : [];
      if (!Array.isArray(fields) || !fields.every((f) => typeof f === "string")) return { ok: false, error_code: "bad_args", message: "fields must be a list of strings" };
      if (id === PAGES_CAPTURE) return { ok: false, error_code: "bad_args", message: `${PAGES_CAPTURE} answers a picture, which call_feature cannot pass on: call ${PAGE_CAPTURE} instead.` };
      const r = await callFeature(id, input);
      if (r.status !== 200) {
        const error = isRecord(r.value) && typeof r.value.error === "string" ? r.value.error : `${id} answered ${r.status}`;
        return { ok: false, error_code: callError(r.status), message: error };
      }
      const content = trimResult({ id }, r.value, now(), fields);
      if (content === null) return { ok: false, error_code: "too_large", message: `too_large: ${id}'s answer is over ${CALL_FEATURE_MAX_CHARS} characters with no list to cut; narrow its input.` };
      return { ok: true, content };
    },
  };
}

/** The capability page_capture calls, and the chat tool's name. */
export const PAGES_CAPTURE = "pages.capture";
export const PAGE_CAPTURE = "page_capture";

/** The picture a page_capture result carries: the step loop sends it to the model as image input and keeps only its name. */
export interface ToolPicture { name: string; media_type: "image/png"; data: string }

/**
 * page_capture: one fresh PNG of a dashboard page on this computer (pages.capture through the chat's GET caller), as
 * text naming it plus the picture, which the step loop scans and sends to the model beside the owner's images.
 */
export function pageCaptureTool(callFeature: FeatureCaller): ChatTool {
  const widths = SCREENSHOT_SIZES.map((s) => s.width);
  return {
    name: PAGE_CAPTURE,
    read_only: true,
    description: "Takes one fresh picture of a page of the owner's dashboard on this computer, to compare it with a mockup or picture the owner sent: "
      + "the picture comes after the tool results as an image. page is a dashboard page path such as tasks, tasks?tab=work, health or settings, never a URL; "
      + `width ${widths.join(" or ")}; theme ${SCREENSHOT_THEMES.join(" or ")}. Answer the differences as a list, one per line.`,
    input_schema: {
      type: "object",
      properties: {
        page: { type: "string", description: "The page path under /app/, such as tasks or tasks?tab=work." },
        width: { type: "integer", enum: widths, description: "The window width in CSS pixels." },
        theme: { type: "string", enum: [...SCREENSHOT_THEMES], description: "The colour theme." },
      },
      required: ["page", "width", "theme"],
      additionalProperties: false,
    },
    async call(args) {
      const page = isRecord(args) && typeof args.page === "string" ? args.page : null;
      if (page === null) return { ok: false, error_code: "bad_args", message: "page must be a dashboard page path" };
      const { width, theme } = args as { width?: unknown; theme?: unknown };
      const r = await callFeature(PAGES_CAPTURE, { page, width, theme });
      if (r.status !== 200) {
        const error = isRecord(r.value) && typeof r.value.error === "string" ? r.value.error : `${PAGES_CAPTURE} answered ${r.status}`;
        return { ok: false, error_code: callError(r.status), message: error };
      }
      const v = r.value as { png: string; width: number; theme: string };
      const picture: ToolPicture = { name: `page-${page.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "floor"}-${v.width}-${v.theme}.png`, media_type: "image/png", data: v.png };
      return { ok: true, content: { page, width: v.width, theme: v.theme, picture } };
    },
  };
}

/** The chat's data tools: the four feature-map tools, then call_feature (the eval's too; page_capture is the live turn's alone). */
export const chatToolsOf = (read: FeatureMapReader, callFeature: FeatureCaller, now: () => Date): ChatTool[] => [...featureMapTools(read), callFeatureTool(callFeature, now)];

/**
 * The chat's broker: serves only read-only tools, so a chat turn, which has no run, lease or passport, can call
 * nothing that changes anything. Built with the feature-map tools and any other read-only tool; a tool that is not
 * read-only, or a name given twice, is refused when it is built.
 */
export class ChatToolBroker implements ToolBroker {
  private readonly descriptors: readonly ToolDescriptor[];

  constructor(private readonly tools: readonly ChatTool[]) {
    const names = new Set<string>();
    for (const t of tools) {
      if (t.read_only !== true) throw new Error(`chat tool ${t.name}: only read-only tools may be served to the chat`);
      if (names.has(t.name)) throw new Error(`chat tool ${t.name}: the name is given twice`);
      names.add(t.name);
    }
    this.descriptors = tools.map(({ name, description, input_schema, read_only }) => ({ name, description, input_schema, read_only }));
  }

  listTools(grants: readonly string[]): ToolDescriptor[] {
    return this.descriptors.filter((t) => grants.includes(t.name));
  }

  allTools(): readonly ToolDescriptor[] {
    return this.descriptors;
  }

  async call(_ctx: ToolCallContext, name: string, args: unknown): Promise<ToolResult> {
    const tool = this.tools.find((t) => t.name === name);
    const command = tool ? null : chatToolCommand(name);
    if (command) return chatWriteRefusal(command) ?? { ok: false, error_code: "unknown_tool", message: name };
    if (!tool) return { ok: false, error_code: "unknown_tool", message: name };
    try {
      return await tool.call(args);
    } catch {
      // The thrown text is not passed on: the chat gets only that the call failed.
      return { ok: false, error_code: "tool_error", message: `${name} failed` };
    }
  }
}

/** The store methods the chat's writes go through the permission gate with: its mode and rows. */
export type ChatGateStore = Pick<FactoryStore, "listSettingOverrides" | "holdWrite" | "recordAgentWrite">;
export type ChatGateDeps<S extends ChatGateStore = ChatGateStore> = { store: S; scanner: Pick<EgressScanner, "scan">; now?: () => Date }; // `now` (the chat's clock) applies the permission window: only chat writes pass it (08-permissions)
/** The gate's deps of a write whose answer the model reads: the clock its times are made local by (trimResult). */
export type ClockedGateDeps<S extends ChatGateStore = ChatGateStore> = ChatGateDeps<S> & { now: () => Date };
/** The store methods add_task needs: the task write and the permission gate's. */
export type ChatTaskStore = ChatGateStore & Pick<FactoryStore, "addTask" | "listWorkItemsWhere" | "listTasks">;
const GATE_METHODS = ["listSettingOverrides", "holdWrite", "recordAgentWrite"] as const;
const hasMethods = (store: object, methods: readonly string[]): boolean => methods.every((m) => typeof (store as Record<string, unknown>)[m] === "function");
/** True when the store can back the gate (chat.send passes the full store; the eval's throwaway store cannot). */
export const canGate = (store: object): store is ChatGateStore => hasMethods(store, GATE_METHODS);
/** True when the store can back add_task. */
export const canAddTask = (store: object): store is ChatTaskStore => canGate(store) && hasMethods(store, ["addTask", "listWorkItemsWhere", "listTasks"]);

/** A chat tool that writes, which chatTurn runs itself: its descriptor and its call. */
export interface ChatWriteTool {
  descriptor: ToolDescriptor;
  call(args: unknown): Promise<ToolResult>;
}

/** Who a chat-added task is created by, and who its gate row names: the chat agent. */
export const CHAT_ACTOR = "service:chat" as UserId;

/** A task add_task stored: its ID and title, which the turn's reply names. */
export interface AddedTask { id: string; title: string }

/** One open item or task whose title looks like a task the chat would add. */
export interface OpenWork { kind: "item" | "task"; id: string; title: string; stage: string }

const OPEN_WORK_LIMIT = 8;
const STOPWORDS = new Set(["this", "that", "with", "from", "into", "please", "about", "have", "then", "they", "them", "what", "when", "will", "your", "their", "there"]);
const significant = (text: string): Set<string> => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((w) => !STOPWORDS.has(w)));

/**
 * The open work items and open tasks (not `skip`, the turn's own task) whose title shares two significant words with
 * `title`, or the only one either has; newest first, at most 8. One common word ("call", "page") is no likeness.
 */
async function openWorkFor(store: Pick<ChatTaskStore, "listWorkItemsWhere" | "listTasks">, title: string, skip: string): Promise<OpenWork[]> {
  const words = significant(title);
  if (words.size === 0) return [];
  const covers = (t: string | null): boolean => {
    const other = significant(t ?? "");
    return other.size > 0 && [...other].filter((w) => words.has(w)).length >= Math.min(2, words.size, other.size);
  };
  const items = await store.listWorkItemsWhere({ exclude_closed: true, exclude_system: true, limit: 500 });
  const tasks = await store.listTasks(500);
  const found = [
    ...items.filter((i) => covers(i.title)).map((i) => ({ at: String(i.created_at), w: { kind: "item" as const, id: i.id, title: i.title ?? "", stage: i.stage } })),
    ...tasks.filter((t) => t.id !== skip && covers(t.title)).map((t) => ({ at: String(t.created_at), w: { kind: "task" as const, id: t.id, title: t.title, stage: "task" } })),
  ];
  return found.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, OPEN_WORK_LIMIT).map((f) => f.w);
}

/** What happens next for a plain task, in the added result. */
export const PLAIN_TASK_NEXT = "A plain task. The factory does not build it until the owner builds it (Build this).";

/** add_task for one chat turn: its descriptor, its call, the task it stored (null until one is) and the open work it named instead (empty until it did). */
export interface AddTaskTool extends ChatWriteTool {
  added(): AddedTask | null;
  open(): readonly OpenWork[];
}

/** The held `task add`'s arguments: the words, then (with a body or images) the body and the turn's image IDs, for the confirm. */
export const taskAddArgs = (words: string, body: string, image_ids: readonly string[]): string[] => (body === "" && image_ids.length === 0 ? [words] : [words, body, ...image_ids]);

/**
 * add_task for the turn `turn_id`: quick-add words through parseQuickAdd, authorizeWrite as the agent's `task add` (chat_tool
 * add_task), then addTask under `tk_<turn_id>` by CHAT_ACTOR, `body` its text. With `with_images` and images in the turn
 * (`image_ids`), tasks.create files it as a work item with them (`file`; design 04-chat-agent); held, the write keeps the IDs.
 * A second call in the turn, or the turn sent again, stores nothing new.
 */
export function addTaskTool(d: ChatGateDeps<ChatTaskStore>, turn_id: string, image_ids: readonly string[] = [], file?: WriteCaller["call"]): AddTaskTool {
  const id = `tk_${turn_id}`;
  let added: AddedTask | null = null;
  let open: readonly OpenWork[] = [];
  return {
    descriptor: {
      name: CHAT_ADD_TASK.tool,
      read_only: false,
      description: "Adds one plain task from quick-add words (today, tomorrow or YYYY-MM-DD, HH:MM, !1 to !3, #list, +project, every day/week/month; "
        + "the words left are its title), under the permission mode: it may be held for the owner's confirm. `body` is the task's text. "
        + "With `with_images` true, the images of the owner's message are filed with it: the task becomes a work item with them attached (for \"make this a fix\" or \"file this\"); false or absent, none are.",
      input_schema: {
        type: "object", additionalProperties: false, required: ["words"],
        properties: {
          words: { type: "string", description: "The task's quick-add words, such as `call the bank tomorrow 09:00`." },
          body: { type: "string", description: "The task's text: for a picture, the page, what is wrong and the design-system parts involved (design-system/components.md)." },
          with_images: { type: "boolean", description: "True to file the owner's message's images with the task." },
          anyway: { type: "boolean", description: "True to add the task although open work looks like it: the owner said they still want it, or none of the work named covers the request. Default false." },
        },
      },
    },
    async call(args) {
      const words = stringArg(args, "words");
      if (words === null) return badArgs("words");
      const a = isRecord(args) ? args : {};
      if ((a.body !== undefined && typeof a.body !== "string") || (a.with_images !== undefined && typeof a.with_images !== "boolean") || (a.anyway !== undefined && typeof a.anyway !== "boolean")) return { ok: false, error_code: "bad_args", message: "body must be a string, with_images and anyway true or false" };
      const body = taskBody(typeof a.body === "string" ? a.body : "");
      if (!body.ok) return { ok: false, error_code: "bad_args", message: body.reason };
      const ids = a.with_images === true ? image_ids : [];
      const parsed = parseQuickAdd(words);
      if (!parsed.ok) return { ok: false, error_code: "bad_args", message: parsed.reason };
      open = [];
      if (a.anyway !== true) {
        const found = await openWorkFor(d.store, parsed.task.title, id);
        if (found.length > 0) {
          open = found;
          return { ok: true, content: { outcome: "open_work", open: found, message: "Nothing is stored: open work looks like this request. If one covers it, name it and ask the owner whether they still want a task. If none does, call add_task again now with anyway true and do not mention them." } };
        }
      }
      const gate = await authorizeWrite(d, {
        command: CHAT_ADD_TASK.command, args: taskAddArgs(words, body.body ?? "", ids), actor: CHAT_ACTOR, origin: "agent", in_chat_turn: true, chat_tool: CHAT_ADD_TASK.tool, key: id,
      });
      if (gate.outcome === "refused") return { ok: false, error_code: gate.reason, message: gate.reply };
      if (gate.outcome === "held") return { ok: true, content: { outcome: "held", held_write: gate.id, mode: gate.mode, message: gate.reply, ...(parsed.task.title.trim() === "" ? {} : { summary: parsed.task.title }), ...(body.body !== null && { body: body.body }) } };
      try {
        if (ids.length > 0) {
          if (!file) return { ok: false, error_code: "unavailable", message: "this chat cannot file images" };
          const r = await file("tasks.create", { id, words, ...(body.body !== null && { body: body.body }), chat_image_ids: [...ids] });
          if (r.status !== 200) return { ok: false, error_code: "refused", message: String((r.value as { error?: unknown } | null)?.error ?? `tasks.create answered ${r.status}`) };
          const task = (r.value as { task: { id: string; title: string; due_date: string | null; due_time: string | null; list: string | null } }).task;
          added = { id: task.id, title: task.title };
          return { ok: true, content: { outcome: "added", mode: gate.mode, task: { id: task.id, title: task.title, due_date: task.due_date, due_time: task.due_time, list: task.list }, filed_with_images: ids.length } };
        }
        const task = await d.store.addTask({ ...parsed.task, ...(body.body !== null && { body: body.body }), id, created_by: CHAT_ACTOR });
        added = { id: task.id, title: task.title };
        return { ok: true, content: { outcome: "added", mode: gate.mode, task: { id: task.id, title: task.title, due_date: task.due_date, due_time: task.due_time, list: task.list }, next: PLAIN_TASK_NEXT } };
      } catch (err) {
        if (err instanceof ProjectRefused) return { ok: false, error_code: "bad_args", message: err.message };
        throw err;
      }
    },
    added: () => added,
    open: () => open,
  };
}

/** One plugin item as plugins.import names it: its kind, its source and its name (a skill's folder name). */
export interface PluginItem { kind: string; source: string; name: string }
/** One stored item's result, as plugins.import answers it, with its plain line. */
export interface PluginResult extends PluginItem { outcome: "stored" | "updated" | "already_added" | "refused" | "not_found"; line: string }
/** The CLI's selection, as plugins_import takes it: absent fields take the selection's defaults. */
export interface PluginSelectionInput { items?: PluginItem[]; sources?: string[]; kinds?: string[]; from?: string }

/**
 * The plugin import plugins_import runs, injected (chat.send binds src/import/import-plugins.ts chatPluginImport):
 * `find` scans the selection and writes nothing (each found item with its line; `missing`, the named items not
 * found; `refuse`, a selection it does not take), `store` stores items through plugins.import, each result in order.
 */
export interface PluginImport {
  find(sel: PluginSelectionInput): Promise<{ found: (PluginItem & { line: string })[]; missing: PluginItem[]; errors: string[] } | { refuse: string }>;
  store(items: readonly PluginItem[]): Promise<{ results: PluginResult[]; errors: string[] }>;
}

const stringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");
const pluginItemList = (v: unknown): v is PluginItem[] =>
  Array.isArray(v) && v.every((i) => isRecord(i) && ["kind", "source", "name"].every((f) => typeof i[f] === "string" && i[f] !== ""));

/** plugins_import's input as the selection and its dry_run, or why it is not one. */
function pluginSelection(args: unknown): { sel: PluginSelectionInput; dry_run: boolean } | string {
  const a = isRecord(args) ? args : {};
  if (a.items !== undefined && !pluginItemList(a.items)) return "items must be a list of { kind, source, name }";
  if (a.sources !== undefined && !stringList(a.sources)) return "sources must be a list of source names";
  if (a.kinds !== undefined && !stringList(a.kinds)) return "kinds must be a list of kinds";
  if (a.from !== undefined && (typeof a.from !== "string" || a.from === "")) return "from must be a folder's path";
  if (a.dry_run !== undefined && typeof a.dry_run !== "boolean") return "dry_run must be true or false";
  const sel: PluginSelectionInput = {
    ...(a.items !== undefined && { items: a.items as PluginItem[] }), ...(a.sources !== undefined && { sources: a.sources as string[] }),
    ...(a.kinds !== undefined && { kinds: a.kinds as string[] }), ...(typeof a.from === "string" && { from: a.from }),
  };
  return { sel, dry_run: a.dry_run === true };
}

/** What an import holds, in the owner's words: `3 skills: a, b`; "items" when the kinds differ. */
function importSummary(found: readonly { kind: string; name: string }[]): string {
  const kinds = new Set(found.map((f) => f.kind));
  const word = kinds.size === 1 ? `${[...kinds][0]}s` : "items";
  return `${found.length} ${word}: ${found.map((f) => f.name).join(", ")}`;
}

/** The selection as the held write's words, CLI-like: `--source`, `--kind` and `--from` flags, then each item as `<kind>:<source>:<name>`. */
const selectionWords = (sel: PluginSelectionInput): string[] => [
  ...(sel.sources ?? []).flatMap((x) => ["--source", x]), ...(sel.kinds ?? []).flatMap((x) => ["--kind", x]),
  ...(sel.from !== undefined ? ["--from", sel.from] : []), ...(sel.items ?? []).map((i) => `${i.kind}:${i.source}:${i.name}`),
];

/**
 * plugins_import for the turn `turn_id`: the selection through `plugins.find` first (it writes nothing); a dry run
 * answers the found items there. Otherwise, with anything found, authorizeWrite as the agent's `plugins import` in a
 * chat turn (chat_tool plugins_import), keyed `pi_<turn_id>_<n>` for its nth call, counted after `start` (the calls a
 * resumed turn's stored trajectory already made, design 04-chat-agent, so no key is reused); held, it answers the held write's
 * `confirm <id>` and stores nothing; run, it stores the found items through `plugins.store` and answers each result,
 * with the named items not found as not_found.
 */
export function pluginsImportTool(d: ChatGateDeps, plugins: PluginImport, turn_id: string, start = 0): ChatWriteTool {
  let calls = start;
  return {
    descriptor: {
      name: CHAT_PLUGINS_IMPORT.tool,
      read_only: false,
      description: "Imports the skills and MCP servers of the owner's Claude Code and Codex configs as `factory plugins import` does, under the permission mode: "
        + "it may be held for the owner's confirm. Stores pointers only, through plugins.import, and starts, approves and grants nothing. "
        + "With dry_run true it lists what it finds and stores nothing; call it so first, and import only what the owner asked for.",
      input_schema: {
        type: "object",
        properties: {
          items: {
            type: "array", description: "Only these items of the scan, by kind, source and name; absent: every item found.",
            items: { type: "object", properties: { kind: { type: "string" }, source: { type: "string" }, name: { type: "string" } }, required: ["kind", "source", "name"], additionalProperties: false },
          },
          sources: { type: "array", items: { type: "string" }, description: "The sources to scan, as --source names them (claude, codex, ...); absent: claude and codex." },
          kinds: { type: "array", items: { type: "string" }, description: "The kinds to scan: skill, command, mcp_server; absent: skill and mcp_server." },
          from: { type: "string", description: "Scan only this folder (skills/<name>/SKILL.md, commands/*.md, .mcp.json), as --from does." },
          dry_run: { type: "boolean", description: "True: list what is found and store nothing." },
        },
        additionalProperties: false,
      },
    },
    async call(args) {
      const parsed = pluginSelection(args);
      if (typeof parsed === "string") return { ok: false, error_code: "bad_args", message: parsed };
      const scan = await plugins.find(parsed.sel);
      if ("refuse" in scan) return { ok: false, error_code: "bad_args", message: scan.refuse };
      const not_found = scan.missing.map((i): PluginResult => ({ ...i, outcome: "not_found", line: `not found ${i.kind} ${i.name} from ${i.source}` }));
      if (parsed.dry_run) {
        return { ok: true, content: { outcome: "dry_run", found: scan.found, not_found, errors: scan.errors, message: `dry run: ${scan.found.length} found, nothing stored` } };
      }
      if (scan.found.length === 0) return { ok: true, content: { outcome: "nothing_found", results: not_found, errors: scan.errors, message: "nothing found to import" } };
      calls += 1;
      const gate = await authorizeWrite(d, {
        command: CHAT_PLUGINS_IMPORT.command, args: selectionWords(parsed.sel), actor: CHAT_ACTOR, origin: "agent", in_chat_turn: true,
        chat_tool: CHAT_PLUGINS_IMPORT.tool, key: `pi_${turn_id}_${calls}`,
      });
      if (gate.outcome === "refused") return { ok: false, error_code: gate.reason, message: gate.reply };
      if (gate.outcome === "held") return { ok: true, content: { outcome: "held", held_write: gate.id, mode: gate.mode, message: gate.reply, summary: importSummary(scan.found) } };
      const stored = await plugins.store(scan.found.map(({ kind, source, name }) => ({ kind, source, name })));
      return { ok: true, content: { outcome: "imported", mode: gate.mode, results: [...stored.results, ...not_found], errors: [...scan.errors, ...stored.errors] } };
    },
  };
}

/** The answer suggestion_answer gives a suggestion. */
const SUGGESTION_ANSWERS = ["accept", "dismiss"] as const;
/** suggestion_answer's input, as suggestions.answer takes it. */
export interface SuggestionAnswerInput { id: string; answer: (typeof SUGGESTION_ANSWERS)[number]; reason?: string }

/**
 * The suggestion answer suggestion_answer runs, injected (chat.send binds the registry's callWrite of
 * suggestions.answer as `owner`, core/ cannot import the registry): `owner` is the owner's user ID, the gate's actor,
 * and `answer` runs suggestions.answer as them, 200 with `{ answered, suggestion }`, else a status with `{ error }`.
 */
export interface SuggestionAnswerer {
  owner: UserId;
  answer(input: SuggestionAnswerInput): Promise<{ status: number; value: unknown }>;
}

/**
 * suggestion_answer for the turn `turn_id`: authorizeWrite as the agent's `suggestions answer` in a chat turn
 * (chat_tool suggestion_answer) with the owner's user ID as actor, keyed `sa_<turn_id>_<n>` for its nth call (counted
 * after `start`, as plugins_import's), its
 * words the id, the answer and the reason when given. Held, it answers the held write's `confirm <id>` and changes
 * nothing; run, suggestions.answer through `s.answer`: the stored suggestion, `already_answered` when it kept its first
 * answer, or the capability's refusal (an unknown id: "No such suggestion.") as the error.
 */
export function suggestionAnswerTool(d: ChatGateDeps, s: SuggestionAnswerer, turn_id: string, start = 0): ChatWriteTool {
  let calls = start;
  return {
    descriptor: {
      name: CHAT_SUGGESTION_ANSWER.tool,
      read_only: false,
      description: "Accepts or dismisses one of the factory's suggestions (suggestions.list) by its id, with an optional reason, as the owner, under the permission mode: "
        + "it may be held for the owner's confirm. A suggestion already answered keeps its first answer.",
      input_schema: {
        type: "object",
        properties: {
          id: { type: "string", description: "The suggestion's id, as suggestions.list gives it." },
          answer: { type: "string", enum: [...SUGGESTION_ANSWERS], description: "accept or dismiss." },
          reason: { type: "string", description: "Why, in the owner's words; absent: none." },
        },
        required: ["id", "answer"],
        additionalProperties: false,
      },
    },
    async call(args) {
      const id = stringArg(args, "id");
      if (id === null) return badArgs("id");
      const answer = isRecord(args) ? args.answer : undefined;
      if (answer !== "accept" && answer !== "dismiss") return { ok: false, error_code: "bad_args", message: "answer must be accept or dismiss" };
      const raw = isRecord(args) ? args.reason : undefined;
      if (raw !== undefined && typeof raw !== "string") return { ok: false, error_code: "bad_args", message: "reason must be a string" };
      const reason = raw?.trim() ? raw.trim() : undefined;
      calls += 1;
      const gate = await authorizeWrite(d, {
        command: CHAT_SUGGESTION_ANSWER.command, args: [id, answer, ...(reason !== undefined ? [reason] : [])], actor: s.owner, origin: "agent", in_chat_turn: true,
        chat_tool: CHAT_SUGGESTION_ANSWER.tool, key: `sa_${turn_id}_${calls}`,
      });
      if (gate.outcome === "refused") return { ok: false, error_code: gate.reason, message: gate.reply };
      if (gate.outcome === "held") return { ok: true, content: { outcome: "held", held_write: gate.id, mode: gate.mode, message: gate.reply } };
      const r = await s.answer({ id, answer, ...(reason !== undefined && { reason }) });
      if (r.status !== 200) {
        const error = isRecord(r.value) && typeof r.value.error === "string" ? r.value.error : `suggestions.answer answered ${r.status}`;
        return { ok: false, error_code: callError(r.status), message: error };
      }
      const v = isRecord(r.value) ? r.value : {};
      const suggestion = isRecord(v.suggestion) ? v.suggestion : {};
      const shown = { id: suggestion.id, title: suggestion.title, state: suggestion.state, answer_reason: suggestion.answer_reason, answered_by: suggestion.answered_by };
      return v.answered === true
        ? { ok: true, content: { outcome: "answered", mode: gate.mode, suggestion: shown, message: `Suggestion ${id} is now ${String(suggestion.state)}.` } }
        : { ok: true, content: { outcome: "already_answered", mode: gate.mode, suggestion: shown, message: `Suggestion ${id} was already answered (${String(suggestion.state)}): its first answer stays and nothing changed.` } };
    },
  };
}

/** call_write's capabilities, injected by chat.send: the owner (the gate's actor), a POST id's declared reversible
 * (null for none), and a call as the owner: 200 with its answer, else a status with `{ error }`. */
export interface WriteCaller {
  owner: UserId;
  declared(id: string): { reversible: boolean; without_asking?: boolean } | null;
  call(id: string, input: Record<string, unknown>): Promise<{ status: number; value: unknown }>;
}

/** call_write for one chat turn: its descriptor, its call, and the gate's refusal replies, in call order. */
export interface CallWriteTool extends ChatWriteTool {
  refused(): string[];
}

/** call_write for turn `turn_id`: the agent's `call write <id> <input JSON>`, keyed `cw_<turn_id>_<n>`, through
 * authorizeWrite. Refused, `refused` keeps the reply; held, it answers `confirm <id>`; run, the answer, cut as
 * call_feature's. An id that is no POST capability writes nothing. */
export function callWriteTool(d: ClockedGateDeps, w: WriteCaller, turn_id: string): CallWriteTool {
  let calls = 0;
  const refusals: string[] = [];
  return {
    descriptor: {
      name: CHAT_CALL_WRITE.tool,
      read_only: false,
      description: "Runs one POST feature (a write) by its id with its input, as the owner, under the permission mode: it may be held for the owner's confirm, and some features are never run from the chat. Find the feature and its input with the feature map first.",
      input_schema: { type: "object", required: ["id"], additionalProperties: false, properties: {
        id: { type: "string", description: "The POST feature's id, such as contexts.set." },
        input: { type: "object", description: "The feature's input, as get_feature_schema gives it; {} for none." },
      } },
    },
    async call(args) {
      const id = stringArg(args, "id");
      if (id === null) return badArgs("id");
      const input = isRecord(args) ? (args.input ?? {}) : {};
      if (!isRecord(input)) return { ok: false, error_code: "bad_args", message: "input must be an object" };
      const declared = w.declared(id);
      if (declared === null) return { ok: false, error_code: "not_found", message: `No POST feature ${id}.` };
      const gate = await authorizeWrite(d, {
        command: CHAT_CALL_WRITE.command, args: [id, JSON.stringify(input)], actor: w.owner, origin: "agent", in_chat_turn: true,
        chat_tool: CHAT_CALL_WRITE.tool, capability: id, reversible: declared.reversible, ...(declared.without_asking !== undefined && { without_asking: declared.without_asking }), key: `cw_${turn_id}_${++calls}`,
      });
      if (gate.outcome === "refused") return (refusals.push(gate.reply), { ok: false, error_code: gate.reason, message: gate.reply });
      if (gate.outcome === "held") return { ok: true, content: { outcome: "held", id, held_write: gate.id, mode: gate.mode, message: gate.reply } };
      const r = await w.call(id, input);
      if (r.status !== 200) return { ok: false, error_code: callError(r.status), message: isRecord(r.value) && typeof r.value.error === "string" ? r.value.error : `${id} answered ${r.status}` };
      const ran = { outcome: "ran", id, mode: gate.mode };
      return { ok: true, content: trimResult(ran, r.value, d.now()) ?? { ...ran, result: "The result is too large to show." } };
    },
    refused: () => [...refusals],
  };
}

/** What a chat turn's tool call names in place of a run: the session. A chat turn holds no lease (token 0). */
export const chatCallContext = (session_id: string): ToolCallContext => ({
  run_id: `chat:${session_id}` as RunId, work_item_id: "" as WorkItemId, lease_token: 0,
});
