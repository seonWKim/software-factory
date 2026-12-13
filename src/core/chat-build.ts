// build_change, the chat's tool that starts the build of a change the owner stated (design 04-chat-agent).

import type { FactoryStore } from "../interfaces/factory-store.js";
import { isRecord } from "../shared/is-record.js";
import type { UserId } from "../shared/types.js";
import { CHAT_BUILD, authorizeWrite } from "./authorize.js";
import { CHAT_ACTOR, type ChatGateDeps, type ChatGateStore, type ChatWriteTool } from "./chat-agent-tools.js";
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
