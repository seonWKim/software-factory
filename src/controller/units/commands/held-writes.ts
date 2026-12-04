// What the permission gate on the commands unit's writes reads and writes (design 08-permissions, local-task-tk_cad55672):
// a sibling of the commands unit, as proposals.ts is. It hands `authorizeWrite` (src/core/authorize.ts) the store,
// for the mode read at each write, the held-write rows (controller_held_writes) and the run agent writes' command
// rows, since the kernel has no such write yet, and the egress scanner, one of the guards. A held write that names
// no work item runs on confirm through its declared capability (HELD_CAPABILITIES, runHeldCapability). The API
// registry, and the chat import's scan (src/import/import-plugins.ts), are imported at that call, as import-plugins.ts
// imports the registry, so loading the controller never loads the capabilities and their handlers.

import { AUTOMATION_COMMAND, type AutomationChat, type AutomationStep, automationTask, confirmCard } from "../../../shared/step-browser.js";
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

/** The gate's store and egress scanner, from the kernel's dependencies. */
export function writeGateDeps(c: Ctx) {
  return { store: c.k.d.store, scanner: c.k.d.scanner };
}

/**
 * Whether the inbox applies command row `cmd`: an agent's row is a write the gate already ran (never applied again);
 * a typed command (`human_command`) first passes `gate`, the guards an agent write passes, in every mode (a secret
 * read, the egress scan of its name and arguments), else its row is stored handled with the refusal, which is logged
 * and replied where it was typed (`reply`).
 * Any other row (an app request, a row from before write origins) applies as before. Safe to run twice: the scan is
 * the same, and a row refused already stays as it is.
 */
export async function inboxApplies(c: Ctx, cmd: InboxCommand, gate: TypedGate, reply: GuardReply): Promise<boolean> {
  if (cmd.write_origin === "agent") return false;
  if (cmd.write_origin !== "human_command") return true;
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
  run(post: Post, held: Pick<Held, "key" | "args">): Promise<string | null>;
}

/** The capability's refusal of answer `r`, or null for a 200. */
function refusalOf(capability: string, r: { status: number; value: unknown }): string | null {
  if (r.status === 200) return null;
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
 * a suggestion's first answer, so a second run changes nothing.
 */
export const HELD_CAPABILITIES: Readonly<Record<string, HeldCapability>> = {
  "task add": { capability: "tasks.create", run: async (post, h) => refusalOf("tasks.create", await post({ id: h.key, words: h.args.join(" ") })) },
  "plugins import": { capability: "plugins.import", run: runImport },
  "suggestions answer": {
    capability: "suggestions.answer",
    run: async (post, h) => {
      const [id, answer, reason] = h.args;
      return refusalOf("suggestions.answer", await post({ id, answer, ...(reason !== undefined && { reason }) }));
    },
  },
};

/**
 * Accept on a routine suggestion that lists recorded steps (design 08-schedules-actions), for the routines unit: the
 * steps, in order, as one held write (`automation run`, keyed by the suggestion, one JSON step per argument) that the
 * suggestion's accept points to; no item is filed and no step runs. Then one confirm card (keyed by the held write) to
 * the owner's `chat`: its steps in order, and Confirm, Save as task and Cancel on automation.run. The card's text is
 * egress-scanned (G5) first: a finding stores nothing. A chat that is down is logged; the held write stays to answer.
 * Safe to run twice: the key holds one write, the accept applies once, the card posts once. Null, or why not.
 */
export async function holdAutomation(c: Ctx, chat: AutomationChat, a: { suggestion_id: string; steps: readonly AutomationStep[]; title: string; by: string }): Promise<string | null> {
  const { store, log, scanner } = c.k.d, args = a.steps.map((step) => JSON.stringify(step));
  if (!(await scanner.scan("comment", confirmCard({ id: "", args }, a.title).text)).clean) return "the suggestion's steps were withheld by the egress scan";
  const actor = a.by as Held["actor"];
  const { write } = await store.holdWrite({ key: `automation:${a.suggestion_id}`, command: AUTOMATION_COMMAND, args, actor, mode: "ask_all" });
  await store.decideRoutineSuggestion(a.suggestion_id, { to: "accepted", by: a.by, filed_ref: write.id });
  log.info("routine suggestion accepted as stored steps", { suggestion_id: a.suggestion_id, held_write: write.id, steps: a.steps.length });
  await chat.post(confirmCard(write, a.title)).catch((e: unknown) => log.warn("the confirm card was not posted: the owner's chat is down", { held_write: write.id, error: String(e) }));
  return null;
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
  const mapped = Object.hasOwn(HELD_CAPABILITIES, held.command) ? HELD_CAPABILITIES[held.command] : undefined;
  if (!mapped) return "it names no stored work item and no capability a confirm can run";
  const principal = await c.unit("auth").allowed({ user_id: actor as Principal["user_id"] }, "approve_spec", held.id);
  if ("refuse" in principal) return principal.refuse;
  const [{ REGISTRY }, { callWrite }] = await Promise.all([import("../../../api/index.js"), import("../../../api/registry.js")]);
  const deps = { store: c.k.d.store, scanner: c.k.d.scanner, clock: c.k.d.clock };
  return mapped.run((input) => callWrite(REGISTRY, deps, mapped.capability, input, principal.user_id), held);
}
