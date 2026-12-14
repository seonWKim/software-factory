// What the permission gate on the commands unit's writes reads and writes (design 08-permissions, local-task-tk_cad55672):
// a sibling of the commands unit, as proposals.ts is. It hands `authorizeWrite` (src/core/authorize.ts) the store,
// for the mode read at each write, the held-write rows (controller_held_writes) and the run agent writes' command
// rows, since the kernel has no such write yet, and the egress scanner, one of the guards. A held write that names
// no work item runs on confirm through its declared capability (HELD_CAPABILITIES, or the chat's call_write's own
// capability: runHeldCapability). The API registry, the chat's write gate (src/core/authorize.ts) and the chat
// import's scan (src/import/import-plugins.ts) are imported at that call, as import-plugins.ts imports the registry,
// so loading the controller never loads the capabilities and their handlers.
// The desktop's queue drain (drainDesktop, design 05-computer-use) runs on the commands unit's poll with the same
// desktop, banks and model a confirmed goal reads: it starts the head queued computer run once the slot is free. The
// run loop (src/computer/computer-run.ts) is imported at that call too, as the registry is.

import { automationTask } from "../../../shared/step-browser.js";
import type { StateChangeDetail } from "../../../shared/types.js";
import type { AuthUnit } from "../auth/auth.unit.js";
import type { Ctx } from "../context.js";
import type { CommandsUnit } from "./commands.unit.js";

type InboxCommand = Parameters<CommandsUnit["handleInboxCommand"]>[0];
type Held = NonNullable<Awaited<ReturnType<Ctx["k"]["d"]["store"]["getHeldWrite"]>>>;
type Principal = Parameters<AuthUnit["allowed"]>[0];
/** `authorizeWrite` on a typed command's name and `args`, as the commands unit calls it: refused with its reason and why, or not. */
type TypedGate = (args: string[]) => Promise<{ outcome: string; reason?: string; why?: string }>;
/** Replies a guard's refusal (`why`) where typed command `cmd` was written, as the commands unit replies any refused command. */
type GuardReply = (cmd: InboxCommand, why: string) => Promise<void>;

/**
 * The state change detail of a command an agent session's CLI sent (write origin `agent`, design 10-event-outbound):
 * applied as the owner's command, but personApproved (the transitions unit) does not count it for the Rule of Two.
 */
export const AGENT_ORIGIN = { write_origin: "agent" } as const satisfies StateChangeDetail;

/** The gate's store and egress scanner, from the kernel's dependencies. */
export function writeGateDeps(c: Ctx) {
  return { store: c.k.d.store, scanner: c.k.d.scanner };
}

/**
 * Whether the inbox applies command row `cmd`: a run agent's write (origin `agent`) is one the gate already ran (never
 * applied again); a typed command (write origin `human_command`, or `agent` from an agent session's CLI, design
 * 10-event-outbound) first passes `gate`, the guards an agent write passes, in every mode (a secret
 * read, the egress scan of its name and arguments), else its row is stored handled with the refusal, which is logged
 * and replied where it was typed (`reply`).
 * Any other row (an app request, a row from before write origins) applies as before. Safe to run twice: the scan is
 * the same, and a row refused already stays as it is.
 */
export async function inboxApplies(c: Ctx, cmd: InboxCommand, gate: TypedGate, reply: GuardReply): Promise<boolean> {
  if (cmd.origin === "agent") return false;
  if (cmd.write_origin === undefined) return true;
  const d = await gate(Object.values(cmd.args).map((v) => (typeof v === "string" ? v : JSON.stringify(v))));
  if (d.outcome !== "refused") return true;
  await c.k.d.store.refuseCommand(cmd.id, d.reason ?? d.outcome);
  c.k.d.log.warn("typed command refused", { command_key: cmd.key, command: cmd.command, reason: d.reason });
  await reply(cmd, d.why ?? String(d.reason));
  return false;
}

/** Runs the held write's mapped capability in process as the confirmer (the registry's callWrite) on `input`. */
type Post = (input: unknown) => Promise<{ status: number; value: unknown }>;

/** A held write that runs a declared capability on confirm: the capability's id, and its run through `post`, the refusal or null. */
interface HeldCapability {
  capability: string;
  run(post: Post, held: Pick<Held, "id" | "key" | "args">): Promise<string | null>;
}

/** The capability's refusal of answer `r`, or null for any 2xx (`items.command` answers 202 Accepted). */
function refusalOf(capability: string, r: { status: number; value: unknown }): string | null {
  if (r.status >= 200 && r.status < 300) return null;
  const error = (r.value as { error?: unknown }).error;
  return `${capability} refused it (${r.status}): ${typeof error === "string" ? error : "no reason given"}`;
}

/**
 * The chat plugins_import's selection back from its held words (src/core/chat-agent-tools.ts selectionWords): each
 * `--source`, `--kind` and `--from` with its value, then each item as `<kind>:<source>:<name>`, the name keeping any
 * `:`. No words: every item the default sources and kinds hold, as the chat's call with no selection.
 */
export function selectionOfWords(words: readonly string[]): { items?: { kind: string; source: string; name: string }[]; sources?: string[]; kinds?: string[]; from?: string } {
  const sources: string[] = [], kinds: string[] = [], items: { kind: string; source: string; name: string }[] = [];
  let from: string | undefined;
  for (let n = 0; n < words.length; n++) {
    const w = words[n]!;
    if (w === "--source") sources.push(words[++n] ?? "");
    else if (w === "--kind") kinds.push(words[++n] ?? "");
    else if (w === "--from") from = words[++n] ?? "";
    else {
      const [kind = "", source = "", ...name] = w.split(":");
      items.push({ kind, source, name: name.join(":") });
    }
  }
  return { ...(items.length > 0 && { items }), ...(sources.length > 0 && { sources }), ...(kinds.length > 0 && { kinds }), ...(from !== undefined && { from }) };
}

/**
 * The chat's plugins import on confirm, as the chat runs it in full mode: its selection rebuilt from the held words
 * and scanned again (chatPluginImport, src/import/import-plugins.ts, imported at the call), then the found items
 * stored through plugins.import with `post`. The refusal: the selection's, nothing found, or plugins.import's.
 */
async function runImport(post: Post, held: Pick<Held, "args">): Promise<string | null> {
  const { chatPluginImport } = await import("../../../import/import-plugins.js");
  const plugins = chatPluginImport(post);
  const scan = await plugins.find(selectionOfWords(held.args));
  if ("refuse" in scan) return scan.refuse;
  if (scan.found.length === 0) return "nothing found to import";
  try {
    await plugins.store(scan.found.map(({ kind, source, name }) => ({ kind, source, name })));
    return null;
  } catch (e) {
    return `plugins.import refused it: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/**
 * The held commands that name no work item, each run on confirm through its declared capability (design
 * 08-permissions): the chat's add_task (`task add`, its words as the arguments) as tasks.create under the held
 * write's own key `tk_<turn id>`, so a second run adds no second task; the chat's plugins import (`plugins import`,
 * its selection as words) scanned again and stored through plugins.import; the chat's suggestion_answer
 * (`suggestions answer`, its words the id, the answer and the reason when given) as suggestions.answer, which keeps
 * a suggestion's first answer, so a second run changes nothing; the chat's computer_goal (`computer run`, its words
 * the goal and its caps) as computer.goal on the held write's own ID, which runs the goal once (design 05-computer-use);
 * the chat's appearance_set (`appearance set`, its words `--mode`, `--theme`, `--see-through` with their values, read
 * back by appearanceOfWords, imported at the call) as appearance.write, which sets the same values again on a second run.
 */
export const HELD_CAPABILITIES: Readonly<Record<string, HeldCapability>> = {
  "task add": {
    capability: "tasks.create",
    // The words, then (taskAddArgs) the item's text and the turn's image IDs: a confirm files the same item with them.
    run: async (post, h) => {
      const [words = "", body = "", ...images] = h.args;
      return refusalOf("tasks.create", await post({ id: h.key, words, ...(body !== "" && { body }), ...(images.length > 0 && { chat_image_ids: images }) }));
    },
  },
  // The words are the title, then the body; the key is the work item's source ID `local-chat-<turn id>`, so a second confirm adds nothing.
  "chat build": {
    capability: "tasks.chat-build",
    run: async (post, h) => {
      const [title = "", body = ""] = h.args;
      return refusalOf("tasks.chat-build", await post({ id: h.key, title, body }));
    },
  },
  "plugins import": { capability: "plugins.import", run: runImport },
  "suggestions answer": {
    capability: "suggestions.answer",
    run: async (post, h) => {
      const [id, answer, reason] = h.args;
      return refusalOf("suggestions.answer", await post({ id, answer, ...(reason !== undefined && { reason }) }));
    },
  },
  "rules remember": {
    capability: "rules.remember",
    run: async (post, h) => {
      const [pushback = "", turn_id = ""] = h.args;
      return refusalOf("rules.remember", await post({ pushback, turn_id }));
    },
  },
  "computer run": { capability: "computer.goal", run: async (post, h) => refusalOf("computer.goal", await post({ held_id: h.id })) },
  "appearance set": {
    capability: "appearance.write",
    run: async (post, h) => refusalOf("appearance.write", await post((await import("../../../core/chat-appearance.js")).appearanceOfWords(h.args))),
  },
};

/**
 * The held command's capability on confirm: its HELD_CAPABILITIES entry, or for the chat's call_write (`call write`,
 * its words the capability's id and its input as JSON) that capability on that input, refused when it is on
 * CHAT_DENIED or its input is not a JSON object. Undefined for any other command.
 */
async function heldCapabilityOf(command: string, args: readonly string[]): Promise<HeldCapability | { refuse: string } | undefined> {
  if (Object.hasOwn(HELD_CAPABILITIES, command)) return HELD_CAPABILITIES[command];
  const { CHAT_CALL_WRITE, CHAT_DENIED } = await import("../../../core/authorize.js");
  if (command !== CHAT_CALL_WRITE.command) return undefined;
  const [capability = "", json = "{}"] = args;
  if (CHAT_DENIED.includes(capability)) return { refuse: `the chat may never run ${capability}` };
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch { /* checked below */ }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { refuse: "its input is not a JSON object" };
  return { capability, run: async (post) => refusalOf(capability, await post(input)) };
}

/** Whether a held command runs on confirm through a capability (never a work item's command): see heldCapabilityOf. */
export async function runsByCapability(command: string): Promise<boolean> {
  return Object.hasOwn(HELD_CAPABILITIES, command) || command === (await import("../../../core/authorize.js")).CHAT_CALL_WRITE.command;
}

/** A capability call in process as the owner (the registry's callWrite), by capability ID. */
type Call = (capability: string, input: unknown) => Promise<{ status: number; value: unknown }>;

/**
 * Save as task on an accepted suggestion's confirm card (design 08-schedules-actions): held write `held` (`automation
 * run`, its recorded steps) as one task through tasks.create, under an ID from the held write's, then its body, the
 * same steps one line each, through tasks.body. The task's ID, or the refusal.
 */
export async function saveAutomationTask(call: Call, held: { id: string; args: readonly string[] }): Promise<{ task_id: string } | { refuse: string }> {
  const task = automationTask(held);
  const refused = refusalOf("tasks.create", await call("tasks.create", { id: task.id, words: task.words })) ?? refusalOf("tasks.body", await call("tasks.body", { id: task.id, body: task.body }));
  return refused ? { refuse: refused } : { task_id: task.id };
}

/**
 * Runs held write `held`, which names no stored work item, as the confirmer `actor`: the owner check a typed command
 * passes (approve_spec, audited), then its mapped capability in process (the registry's callWrite: the same input
 * check, run and output check as its HTTP route). The refusal (not the owner, or the capability's), else null;
 * a command with no mapped capability, or a confirmer who is not the owner, runs nothing.
 */
export async function runHeldCapability(c: Ctx, held: Pick<Held, "id" | "command" | "key" | "args">, actor: string): Promise<string | null> {
  const mapped = await heldCapabilityOf(held.command, held.args);
  if (!mapped) return "it names no stored work item and no capability a confirm can run";
  if ("refuse" in mapped) return mapped.refuse;
  const principal = await c.unit("auth").allowed({ user_id: actor as Principal["user_id"] }, "approve_spec", held.id);
  if ("refuse" in principal) return principal.refuse;
  const [{ REGISTRY }, { callWrite }] = await Promise.all([import("../../../api/index.js"), import("../../../api/registry.js")]);
  // A goal run's desktop, computer.banks and model, read by computer.goal, and the context folders' checks, read by
  // contexts.set, as the dashboard's settings (UiSettings). A capability's own owner check (ownerOf) gets the same
  // decision the confirmer just passed, asked again for the user it names.
  const d = c.k.d, g = desktopDeps(c), settings = { computer: g.computer, computer_banks: g.banks, ask: { llm: g.llm }, ...(d.contexts && { contexts: d.contexts }) };
  const authorize = async (user_id: Principal["user_id"]) => {
    const r = await c.unit("auth").allowed({ user_id }, "approve_spec", held.id);
    return "refuse" in r ? { allow: false as const, reason: r.refuse } : { allow: true as const };
  };
  const deps = { store: d.store, scanner: d.scanner, clock: d.clock, settings, pauses: { authorize } };
  return mapped.run((input) => callWrite(REGISTRY, deps, mapped.capability, input, principal.user_id), held);
}

/** The desktop, computer.banks, model, store, scanner and Clock a computer run reads, from the kernel's dependencies. */
function desktopDeps(c: Ctx) {
  const d = c.k.d;
  return { computer: d.computer?.computer ?? null, banks: d.computer?.banks ?? [], llm: d.llm ?? null, store: d.store, scanner: d.scanner, clock: d.clock };
}

/**
 * One pass of the desktop's queue (the commands unit's poll): drops queued goals whose held write is no longer
 * confirmed, and starts the head queued run once the slot is free or its lease expired. The started run goes on
 * past this poll; its end is logged. Answers the started run's promise, for tests to await, or null.
 */
export async function drainDesktop(c: Ctx): Promise<Promise<unknown> | null> {
  // An empty queue, nearly every poll, loads no run loop: the first poll would wait for that import.
  if ((await c.k.d.store.listComputerQueue()).length === 0) return null;
  const { drainComputerQueue } = await import("../../../computer/computer-run.js");
  const log = c.k.d.log, pass = await drainComputerQueue(desktopDeps(c));
  for (const x of pass.dropped) log.info("queued computer run dropped", { run_id: x.run_id, reason: x.why });
  const s = pass.started;
  if (!s) return null;
  log.info("queued computer run started", { run_id: s.run_id, kind: s.kind });
  return s.done.then(
    (a) => log.info("queued computer run ended", { run_id: s.run_id, status: a.status, reason: a.reason }),
    (err: Error) => log.warn("queued computer run failed", { run_id: s.run_id, error: err.message }),
  );
}
