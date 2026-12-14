// The chat's build tools (design 04-chat-agent): build_change starts the build of a change the owner stated, build_now
// builds a queued item or a task at once, revise_build sends feedback on the session's open build.

import type { FactoryStore } from "../interfaces/factory-store.js";
import type { LLMMessage } from "../shared/llm-provider.js";
import { isRecord } from "../shared/is-record.js";
import type { UserId } from "../shared/types.js";
import { CHAT_BUILD, authorizeWrite } from "./authorize.js";
import { CHAT_ACTOR, type ChatGateDeps, type ChatGateStore, type ChatWriteTool, type WriteCaller, callWriteTool } from "./chat-agent-tools.js";
import { type Added, addedOf, resultsOf } from "./chat-reply.js";
import { CHAT_BUILD_SOURCE, NO_PROJECT_KEY, createLocalItem } from "./task-build.js";
import { taskBody } from "./tasks.js";

/** Whether `body` has a word that `title` has not: a body that only says the title again describes no change. */
const saysMore = (body: string, title: string): boolean => {
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const said = new Set(words(title));
  return words(body).some((w) => !said.has(w));
};

/**
 * build_change for the turn `turn_id` (design 04-chat-agent): a request to change code or docs as one local work item
 * (createLocalItem) with source ID `local-chat-<turn id>`, so the turn sent again adds none. `project` reads the stored project
 * key first: with none it answers NO_PROJECT_KEY and writes nothing, not even a held card. A body that adds no word to the title is refused, so no card asks about an undecided change. Then authorizeWrite as the agent's
 * `chat build` (chat_tool build_change, args the title and the body): held in ask_all and ask_irreversible, built at once in
 * full; Build on the held card runs tasks.chat-build under the same key.
 */
export function buildChangeTool(d: ChatGateDeps<ChatGateStore & Pick<FactoryStore, "createWorkItem">>, turn_id: string, project: () => Promise<string | null>, user: UserId): ChatWriteTool & { built(): { id: string; title: string } | null } {
  const key = `${CHAT_BUILD_SOURCE}${turn_id}`;
  let built: { id: string; title: string } | null = null;
  return {
    descriptor: {
      name: CHAT_BUILD.tool,
      read_only: false,
      description: "Starts the build of a change to the code or the docs the owner asked for (for example \"update the README to say X\"): one local work item from `title` and `body`, "
        + "held for the owner's Build click unless the permission mode lets it run. Only for a change the owner has stated. Not for the owner's personal to-dos (add_task). Call it once per request.",
      input_schema: {
        type: "object", additionalProperties: false, required: ["title", "body"],
        properties: {
          title: { type: "string", description: "The change itself, in one short line (\"Name the dashboard's port in the README\", not \"Update the README\")." },
          body: { type: "string", description: "What to change, where, and why when the owner said, in full: the owner reads it on the card before anything is built." },
        },
      },
    },
    async call(args) {
      const a = isRecord(args) ? args : {};
      const title = typeof a.title === "string" ? a.title.trim() : "";
      const text = taskBody(typeof a.body === "string" ? a.body : "");
      if (title === "" || typeof a.body !== "string" || !text.ok) return { ok: false, error_code: "bad_args", message: text.ok ? "title must be a non-empty string and body a string" : text.reason };
      const body = text.body ?? "";
      if (!saysMore(body, title)) return { ok: false, error_code: "no_change_stated", message: "Nothing was held: the body says no more than the title, so nobody can tell what would be built. Put what to change and where in the body. If the owner did not say it, ask the owner and call no tool." };
      const projectKey = await project();
      if (projectKey === null) return { ok: false, error_code: "no_project_key", message: NO_PROJECT_KEY };
      const gate = await authorizeWrite(d, { command: CHAT_BUILD.command, args: [title, body], actor: CHAT_ACTOR, origin: "agent", in_chat_turn: true, chat_tool: CHAT_BUILD.tool, key });
      if (gate.outcome === "refused") return { ok: false, error_code: gate.reason, message: gate.reply };
      if (gate.outcome === "held") return { ok: true, content: { outcome: "held", held_write: gate.id, mode: gate.mode, message: gate.reply, summary: title, body } };
      const r = await createLocalItem(d.store, { source_id: key, title, body, project: projectKey, user });
      built = { id: r.item.id, title };
      return { ok: true, content: { outcome: "built", mode: gate.mode, work_item_id: r.item.id, title, created: r.created } };
    },
    built: () => built,
  };
}

/**
 * build_now for turn `turn_id` ("Build it now", design 04-chat-agent): `items.command` with `retry` for a queued item, or
 * `tasks.build` for a task with no work item yet, through call_write's gate as a write that cannot be undone: held in
 * ask_all and ask_irreversible (items.command in every mode), run as the owner on Confirm.
 */
export function buildNowTool(d: Parameters<typeof callWriteTool>[0], w: WriteCaller, turn_id: string): ChatWriteTool {
  const inner = callWriteTool(d, { ...w, declared: (id) => (w.declared(id) === null ? null : { reversible: false }) }, `bn_${turn_id}`);
  return {
    descriptor: {
      name: "build_now",
      read_only: false,
      description: "Asks for a queued work item or a task to be built now by the next free worker, as one held card the owner confirms. Give item_id for a queued work item, or task_id for a task that has no work item yet.",
      input_schema: { type: "object", additionalProperties: false, properties: {
        item_id: { type: "string", description: "The queued work item's ID." },
        task_id: { type: "string", description: "The task's ID, when it has no work item yet." },
      } },
    },
    async call(args) {
      const field = (k: string) => { const v = (args as Record<string, unknown> | null)?.[k]; return typeof v === "string" && v.trim() !== "" ? v.trim() : null; };
      const [item, task] = [field("item_id"), field("task_id")];
      if ((item === null) === (task === null)) return { ok: false, error_code: "bad_args", message: "give exactly one of item_id and task_id" };
      const r = await inner.call(item !== null ? { id: "items.command", input: { id: item, command: "retry" } } : { id: "tasks.build", input: { id: task } });
      return r.ok && typeof r.content === "object" && r.content !== null ? { ...r, content: { ...r.content, summary: `Build ${item ?? task} now` } } : r;
    },
  };
}

/** The session's open build: the newest build_change item in its history that is in the `item_ids` of an answered turn of this session, or null. */
export async function openBuild(store: Partial<Pick<FactoryStore, "listChatTurns">>, session_id: string, history: readonly LLMMessage[]): Promise<string | null> {
  if (!store.listChatTurns) return null;
  const answered = new Set((await store.listChatTurns(500)).filter((t) => t.session_id === session_id && t.status === "answered").flatMap((t) => t.item_ids ?? []));
  return resultsOf(history).flatMap(({ call, content }) => { const a = addedOf(call, content); return a?.built && answered.has(a.id) ? [a.id] : []; }).at(-1) ?? null;
}

export const REVISE_BUILD = "revise_build";

/** revise_build (design 04-chat-agent): `items.command` revise on `item_id`, the session's open build, held through call_write's gate. The model gives only the feedback. */
export function reviseBuildTool(d: Parameters<typeof callWriteTool>[0], w: WriteCaller, turn_id: string, item_id: string): ChatWriteTool & { revised(): Added | null } {
  const inner = callWriteTool(d, { ...w, declared: (id) => (w.declared(id) === null ? null : { reversible: false }) }, `rb_${turn_id}`);
  let revised: Added | null = null;
  return {
    descriptor: {
      name: REVISE_BUILD,
      read_only: false,
      description: "Sends the owner's feedback on the change you built in this chat as a revision of the same build, held as one card for the owner's click. Give the feedback in the owner's words.",
      input_schema: { type: "object", required: ["feedback"], additionalProperties: false, properties: { feedback: { type: "string", description: "What the owner wants changed in the build." } } },
    },
    async call(args) {
      const note = String((args as Record<string, unknown> | null)?.feedback ?? "").trim();
      if (note === "") return { ok: false, error_code: "bad_args", message: "give the feedback" };
      const r = await inner.call({ id: "items.command", input: { id: item_id, command: "revise", note } });
      const outcome = r.ok ? (r.content as { outcome?: unknown } | null)?.outcome : undefined;
      if (outcome === "held" || outcome === "ran") revised = { id: item_id, title: note, revised: outcome === "held" ? "held" : "sent" };
      return r.ok && outcome === "held" ? { ...r, content: { ...(r.content as object), summary: `Revise ${item_id}`, body: note } } : r;
    },
    revised: () => revised,
  };
}
