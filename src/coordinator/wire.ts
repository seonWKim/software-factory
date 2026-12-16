// The coordinator's wiring (design 05-coordinator): what compose hands the controller as `coordinator`. The lease is the
// sync lease row `coordinator` (src/core/lease.ts), held for one cycle: it outlasts one agent call (run_timeout_ms plus
// a margin), so a replica that stopped mid-cycle is taken over once that much time has passed.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { StoreLease, syncLeaseOps } from "../core/lease.js";
import type { Logger } from "../shared/log.js";
import type { FactoryConfig } from "../shared/config-types.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import { storeSql } from "../impl/store/sql/store-sql.js";
import { type AgentDeps, COORDINATOR_PROMPT, coordinatorAgent } from "./agent.js";
import { readOnlyTools } from "../impl/schedule-action/routed-action.js";
import { createLocalItem } from "../core/task-build.js";
import type { CliResult } from "../core/local-cli-run.js"; import { resolveItem } from "../core/local-cli-refs.js";
import type { RunId, UserId, WorkItem, WorkItemId } from "../shared/types.js";
import type { CoordinatorPorts } from "../core/controller-deps.js";
import { COORDINATOR_COMMANDS, COORDINATOR_LEASE, type ChatAnswer, type ChatCommand, Coordinator, type CoordinatorChatParts } from "./cycle.js";
import { CoordinatorStore } from "./store.js";

/** How long the cycle's lease outlasts one agent call. */
const LEASE_MARGIN_MS = 5 * 60_000;

interface WiringDeps extends Omit<AgentDeps, "prompt" | "config"> {
  store: FactoryStore;
  /** The injected Clock, as the lease takes it. */
  clock: ConstructorParameters<typeof StoreLease>[1];
  config: FactoryConfig;
  /** This replica, as the lease's owner. */
  owner: string;
  /** Where prompts/ lives. */
  codeRoot: string;
  log: Logger;
}

export function coordinatorWiring(d: WiringDeps): (ports: CoordinatorPorts) => Coordinator {
  const lease = new StoreLease(syncLeaseOps(d.store, COORDINATOR_LEASE), d.clock, { lease_ms: d.config.run_timeout_ms + LEASE_MARGIN_MS, heartbeat_ms: d.config.heartbeat_ms }, d.owner);
  const agent = coordinatorAgent({ ...d, prompt: () => readFile(join(d.codeRoot, COORDINATOR_PROMPT), "utf8").catch(() => null) });
  const parts = { store: new CoordinatorStore(storeSql(d.store)), lease, agent, clock: d.clock, log: d.log, chat: chatParts(d) };
  return (ports) => new Coordinator(parts, ports);
}

/** The agent's standing instructions in the Factory thread (the secrets never enter it: it reads the thread and the repository only). */
const CHAT_PROMPT = [
  "You are the coordinator of a software factory, talking with its owner in the Factory chat thread. The thread so far is your prompt: lines in brackets are what the factory stored (progress, reports, questions and answers).",
  `You act only through these commands: ${COORDINATOR_COMMANDS.join(", ")}. Name an item by its id; for revise, hold and reject put the owner's words in text; for task create put the title in text. The factory refuses any other command and checks each one itself.`,
  "Answer the owner's last message with a short reply and the commands it asks for. When you need the owner to choose, ask one question with its options (they become buttons) and take no command that depends on it until the answer comes in a later line.",
  "Never include secrets, file contents or file system paths. Answer only with the JSON object the output schema asks for.",
].join("\n\n");

const CHAT_SCHEMA = {
  type: "object", required: ["reply", "commands"],
  properties: {
    reply: { type: "string" },
    commands: { type: "array", items: { type: "object", required: ["command", "reason"], properties: { command: { type: "string" }, item: { type: "string" }, text: { type: "string" }, reason: { type: "string" } } } },
    question: { type: "object", required: ["text", "options"], properties: { text: { type: "string" }, options: { type: "array", items: { type: "string" } } } },
  },
} as const;

/** The chat answer in the runner's output; malformed parts are left out (the cycle checks every command in code). */
function chatAnswerOf(output: unknown): Pick<ChatAnswer, "reply" | "commands" | "question"> {
  const o = (output ?? {}) as { reply?: unknown; commands?: unknown; question?: { text?: unknown; options?: unknown } };
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const commands: ChatCommand[] = Array.isArray(o.commands)
    ? o.commands.flatMap((c: Record<string, unknown>) => typeof c?.command === "string" ? [{ command: c.command, item: typeof c.item === "string" ? c.item : null, text: str(c.text), reason: str(c.reason) }] : [])
    : [];
  const options = Array.isArray(o.question?.options) ? o.question.options.filter((x): x is string => typeof x === "string") : [];
  return { reply: str(o.reply), commands, question: typeof o.question?.text === "string" && options.length > 0 ? { text: o.question.text, options } : null };
}

/** The Factory thread's run through plugins.runner and the capabilities its commands go through (design 05-coordinator). */
function chatParts(d: WiringDeps): CoordinatorChatParts {
  const { store } = d;
  // Loaded when a task is created: a top-level import would add an engine→feature edge to the layering ratchet.
  const project = async () => (await import("../ui/settings-api.js")).storeProjectResolver(store, d.config.repo)();
  const actor = "service:coordinator" as UserId;
  return {
    threads: store,
    agent: async ({ run_id, history }) => {
      const handle = await d.sandbox.create({ repo: d.config.repo.path, branch: null, base_ref: d.config.repo.base_branch });
      try {
        const result = await d.runner.run({
          run_id: run_id as RunId, work_item_id: `coordinator:${run_id}` as WorkItemId, role: "triage", sandbox: handle,
          system_prompt: CHAT_PROMPT, prompt: history.map((m) => `${m.role === "user" ? "owner" : "coordinator"}: ${m.content}`).join("\n"),
          tools: readOnlyTools(d.tools), tool_grants: [], lease_token: 0, env_allowlist: {}, deny_paths: d.config.deny_paths, writable_paths: [],
          model_class: "standard", timeout_ms: d.config.run_timeout_ms, output_schema: CHAT_SCHEMA as unknown as Record<string, unknown>, signal: new AbortController().signal,
        });
        const { cost_usd, input_tokens, output_tokens } = result.usage;
        return { status: result.status, ...chatAnswerOf(result.output), cost_usd, tokens: input_tokens + output_tokens, ...(result.error ? { error: result.error.slice(0, 500) } : {}) };
      } finally {
        await d.sandbox.destroy(handle);
      }
    },
    item: async (token) => {
      const r: WorkItem | CliResult = await resolveItem(store, token);
      return "lines" in r ? undefined : r;
    },
    // The inbox row the CLI writes (src/core/local-cli-run.ts), as an agent write: the controller's permission gate applies it, or holds it for the owner.
    command: async (command, item, text, key) => {
      await store.appendCliCommand({ key: `coordinator-chat:${key}:${command}`, actor, command, args: { item: item.id, ...(text !== "" ? { text } : {}) }, write_origin: "agent" });
      return null;
    },
    createTask: async (title, body, key) => {
      const p = await project();
      if (!p) return "no project is stored yet";
      await createLocalItem(store, { source_id: `local-${key}`, title, body, project: p.key, user: actor });
      return null;
    },
    clean: async (text) => ((await d.scanner.scan("ui", text)).clean ? text : null),
  };
}
