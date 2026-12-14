// What the chat eval offers a question that names `writes` (design 04-chat-eval): the chat's write tools over a gate
// that holds every write in memory and runs none, and a factory context of two small files whose faults are known, so
// a judge can tell a suggestion the chat saw from one it made up. Never the owner's store or checkout.

import type { EgressScanner } from "../shared/egress-scanner.js";
import type { HeldWrite, NewHeldWrite } from "../shared/stores/held-writes.js";
import type { Timestamp, UserId } from "../shared/types.js";
import type { ChatDeps } from "./chat-agent.js";
import type { HeldInTurn } from "./chat-tool-call.js";
import type { ChatTool } from "./chat-agent-tools.js";
import { contextTools } from "./contexts.js";

/** The README has three faults: an old Node version (package.json says 22), no dashboard address and an empty Commands part. */
const FILES: Readonly<Record<string, string>> = {
  "README.md": "# Software factory\n\nAgents build your work items and ask you before they merge.\n\n## Start\n\n1. Install Node 18.\n2. Run `npm install`, then `npm run build`.\n3. Run `npm run factory ui` and open the dashboard.\n\n## Commands\n\nTODO: list the commands.\n",
  "package.json": '{\n  "name": "software-factory",\n  "engines": { "node": ">=22.18" },\n  "scripts": { "build": "node scripts/build.mjs", "factory": "node dist/main.js" }\n}\n',
};
const ROOT = "/factory";

/** context_search and context_read over the two files, as the context named factory. */
export const evalContextTools = (scanner: EgressScanner): ChatTool[] => contextTools([{ name: "factory", path: ROOT, enabled: true }], {
  list: async (dir) => (dir === ROOT ? Object.keys(FILES).map((name) => ({ name, type: "file" as const })) : []),
  read: async (file) => FILES[file.slice(ROOT.length + 1)] ?? "",
  realpath: async (p) => (p === ROOT || p.slice(ROOT.length + 1) in FILES ? p : null),
}, scanner);

const never = async (): Promise<never> => {
  throw new Error("the eval runs no write");
};

/** `deps` with every write tool of the chat offered, each call held (ask_all) and none run. */
export function withHeldWrites(deps: ChatDeps): ChatDeps {
  const held: HeldWrite[] = [];
  const at = deps.clock.now().toISOString() as Timestamp;
  const owner = "local:owner" as UserId;
  const store = {
    ...deps.store,
    listSettingOverrides: async () => [{ key: "permission_mode", project: "", value: '"ask_all"', set_by: owner, set_at: at }],
    holdWrite: async (w: NewHeldWrite) => {
      const write: HeldWrite = { ...w, args: [...w.args], id: `hw_${held.length + 1}`, write_origin: "agent", status: "pending", created_at: at };
      held.push(write);
      return { created: true, write };
    },
    listWorkItemsWhere: async () => [], listTasks: async () => [], // no open work: add_task reads it first
    recordAgentWrite: never, addTask: never, createWorkItem: never,
  };
  return { ...deps, store, project: async () => "eval", writes: { owner, declared: () => ({ reversible: false }), call: never } };
}

/** The reply with the cards under it, as the owner reads them: what the judge grades. */
export const withCards = (reply: string, held: readonly HeldInTurn[] = []): string =>
  [reply, ...held.map((h) => `[Card under the reply, waiting for the owner: ${h.tool}${h.summary !== undefined ? `\nTitle: ${h.summary}` : ""}${h.body !== undefined ? `\nBody: ${h.body}` : ""}]`)].join("\n\n");
