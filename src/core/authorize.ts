import type { UserId } from "../shared/types.js";
import { COMMAND_TABLE } from "../shared/command-table.js";
import permissionMode from "../controller/settings/permission-mode.setting.js";
import { windowOfJson } from "../controller/settings/permission-window.setting.js";
import { PERMISSION_MODES, type PermissionMode } from "../shared/stores/permission-mode.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import type { AuthAction, AuthDecision, AuthProvider, AuthResource, ExternalIdentity, Principal } from "../shared/auth-provider.js";
import type { FactoryStore } from "../interfaces/factory-store.js"; import { NOT_OWNER } from "../shared/owner-refusal.js";

/**
 * The one owner check (design 08-permissions, One owner; phase A of issue #575). Every command path (the controller
 * units, the command inbox, the local CLI, the dashboard commands and approve_tool) reaches `authorizeOwner` through
 * `OwnerAuth`: the caller's identity, resolved to a factory user, must be the store's owner (identity_owner, issue
 * #577). Anyone else is refused as `not_owner`. Each command decision, allowed or refused, writes one authz_audit row
 * with passport `none`; a read-only check (`check`: a page asking whether to show a command) writes one only when it
 * refuses (design 08-permissions). Service principals (the controller's auto mode, the worker's and outbound's tool calls) keep
 * their passport checks and never reach it.
 */

/** The identity the environment gives when it names no one: never the owner. */
export const ANONYMOUS_USER = "local:anonymous" as UserId;

/**
 * Actions any caller may take: a work request is not a command, and the intake label stays its gate. Every other
 * action is the owner's.
 */
const OPEN_ACTIONS: readonly AuthAction[] = ["submit_work"];
/** A chat account no link maps to a factory user: a chat source has no intake label, so it may not file work either. */
const UNLINKED_CHAT = /^(slack|oidc):/;

export type OwnerStore = Pick<FactoryStore, "resolveLink" | "getOwner" | "claimOwner" | "recordOwnerDecision">;

/** The factory user of a local identity: the subject when it is already a user ID, else `local:<subject>`. */
export function localUserId(identity: ExternalIdentity): UserId | null {
  if (identity.provider !== "local") return null;
  return (/^[a-z]+:\S+$/.test(identity.subject) ? identity.subject : `local:${identity.subject}`) as UserId;
}

/**
 * The factory user of `identity`: its linked user first (by provider and subject only, never a display name), else
 * a local identity's own ID, else `<provider>:<subject>`, which is never the owner unless linked.
 */
export async function factoryUserOf(store: Pick<OwnerStore, "resolveLink">, identity: ExternalIdentity): Promise<UserId> {
  return (await store.resolveLink(identity.provider, identity.subject)) ?? localUserId(identity) ?? (`${identity.provider}:${identity.subject}` as UserId);
}

/**
 * The owner check: `user_id` must be the store's owner. A local user ID asked while the store has no owner
 * claims it (solo needs no setup: you are the owner on your first command); `anonymous` never does, and an account
 * of another provider never claims it. `submit_work` stays open to any caller but an unlinked chat account.
 */
export async function authorizeOwner(store: Pick<OwnerStore, "getOwner" | "claimOwner">, user_id: UserId, action: AuthAction): Promise<AuthDecision> {
  if (OPEN_ACTIONS.includes(action) && !UNLINKED_CHAT.test(user_id)) return { allow: true };
  if (user_id === ANONYMOUS_USER) return { allow: false, reason: NOT_OWNER };
  let owner = await store.getOwner();
  if (owner === null && user_id.startsWith("local:")) owner = await store.claimOwner(user_id);
  return owner === user_id ? { allow: true } : { allow: false, reason: NOT_OWNER };
}

/** The owner check as an AuthProvider: what compose gives every command path. No grant, no remote call; audited. */
export class OwnerAuth implements AuthProvider {
  constructor(private readonly store: OwnerStore) {}

  async resolve(identity: ExternalIdentity): Promise<Principal> {
    return { user_id: await factoryUserOf(this.store, identity) };
  }

  /** The resource does not matter: the owner may act on every one, anyone else on none. */
  authorize(principal: Principal, action: AuthAction, resource?: AuthResource): Promise<AuthDecision> {
    return this.decide(principal, action, resource, true);
  }

  /** A read-only check (a page load asking whether to offer a command): decided as `authorize`, audited only when refused. */
  check(principal: Principal, action: AuthAction, resource?: AuthResource): Promise<AuthDecision> {
    return this.decide(principal, action, resource, false);
  }

  private async decide(principal: Principal, action: AuthAction, resource: AuthResource | undefined, auditAllowed: boolean): Promise<AuthDecision> {
    const decision = await authorizeOwner(this.store, principal.user_id, action);
    if (decision.allow && !auditAllowed) return decision;
    await this.store.recordOwnerDecision({
      principal: principal.user_id, action, ...(resource ? { resource } : {}), allow: decision.allow, reason: decision.allow ? "allowed" : decision.reason,
    });
    return decision;
  }
}

/**
 * The permission gate (design 08-permissions, local-task-tk_cad55672). Agent writes, from a chat tool call (only
 * the chat's writes, CHAT_WRITES, pass the gate there) or a coordinator step, and typed commands (`human_command`, from the command inbox) go through `authorizeWrite`: the
 * guards first (a write that reads a secret, then the egress scan of its arguments), refused in every mode and for
 * both origins with their own reasons; then the mode, read from the store at this write; then `permissionGate`. An
 * agent write that runs is stored once as a handled command row (`recordAgentWrite`, keyed by `key`) with origin
 * `agent` and its mode; a held one once (`holdWrite`, keyed by `key`) for the owner's `confirm <id>`, with its mode.
 * A typed command is never gated: its row is already stored, with its mode.
 */

/** Who wrote a command: a person's typed command, or an agent (inbound_commands.write_origin). */
export type WriteOrigin = "human_command" | "agent";
/** A guard's refusal: the write reads a secret (G1: agents never read secrets). */
export const SECRET_READ = "secret_read";
/** A guard's refusal: the egress scan (G5) flagged the write's arguments; the tool gate's reason. */
export const EGRESS_BLOCKED = "egress_blocked";
/** The commands that read a secret, refused by G1 for both origins: none declares it today. */
const SECRET_COMMANDS: readonly string[] = [];
/** The gate's refusal: an agent write in a chat turn, in every mode, but the chat's writes (CHAT_WRITES). */
export const AGENT_WRITE_IN_CHAT = "agent_write_in_chat";
/**
 * The writes a chat turn may make (design 08-permissions, 04-chat-agent): the chat's add_task tool, which is the
 * table's `task add` (personal to-dos), its build_change tool, the write `chat build` (a code or doc change as one local work item, tasks.chat-build), its plugins_import tool, the table's `plugins import`, and its suggestion_answer tool, the
 * write `suggestions answer` (suggestions.answer; no command table entry, so it counts as irreversible), and its
 * computer_goal tool, the write `computer run` (computer.goal), and its call_write tool, the write `call write` (any
 * POST capability by its id, its words the id and its input as JSON; reversible as the capability declares it, else
 * irreversible). Each goes through the mode like any agent write, but `computer run`, `chat build` and `plugins import`
 * are held in every mode, full too (ALWAYS_HELD, design 05-computer-use, 08-permissions), so is call_write of a schedules.* write (not draft or improve, which store
 * nothing and run in every mode), a call_write is held in `full` unless its capability declares `without_asking`
 * (design 08-permissions), and call_write of a capability on CHAT_DENIED is refused in every mode; every other write
 * from a chat turn is refused.
 */
export const CHAT_ADD_TASK = { tool: "add_task", command: "task add" } as const;
export const CHAT_PLUGINS_IMPORT = { tool: "plugins_import", command: "plugins import" } as const;
export const CHAT_SUGGESTION_ANSWER = { tool: "suggestion_answer", command: "suggestions answer" } as const;
export const CHAT_COMPUTER_GOAL = { tool: "computer_goal", command: "computer run" } as const;
/** The chat's appearance_set tool, the write `appearance set` (appearance.write; no command table entry, so it counts as irreversible). */
export const CHAT_APPEARANCE = { tool: "appearance_set", command: "appearance set" } as const;
/** The chat's remember_rule tool, the write `rules remember` (rules.remember files a rule candidate; the call passes capability rules.remember as reversible, so ask_irreversible runs it). */
export const CHAT_REMEMBER = { tool: "remember_rule", command: "rules remember" } as const;
/** The chat's build_change tool, the write `chat build` (tasks.chat-build; held in every mode: ALWAYS_HELD). Its work item's source ID is `local-chat-<turn id>`. */
export const CHAT_BUILD = { tool: "build_change", command: "chat build" } as const;
export const CHAT_CALL_WRITE = { tool: "call_write", command: "call write" } as const;
export const CHAT_WRITES: readonly { tool: string; command: string }[] = [CHAT_ADD_TASK, CHAT_PLUGINS_IMPORT, CHAT_SUGGESTION_ANSWER, CHAT_COMPUTER_GOAL, CHAT_APPEARANCE, CHAT_REMEMBER, CHAT_BUILD, CHAT_CALL_WRITE];
/**
 * The capabilities call_write never runs from a chat turn, in any mode (design 08-permissions): the model credential,
 * the pack approvals and every setting (permission_mode and the guards among them) stay owner-typed, a project file
 * write stays on the page, the data question stays on the page too (its model writes SQL, and SQL can return a hidden
 * value in pieces no scan knows), and the chat's own writes go through their own tools.
 */
export const CHAT_DENIED: readonly string[] = [
  "model.credential-write", "packs.approvals", "tasks.create", "plugins.import", "suggestions.answer", "computer.goal", "projects.write-file", "settings.write", "data.ask", "tasks.chat-build",
  "chat.held", "chat.command", "chat.send", "chat.continue",
];
/** The gate's refusal: call_write of a capability on CHAT_DENIED, or of none. */
export const CHAT_WRITE_DENIED = "chat_write_denied";
/**
 * The agent writes held for the owner's confirm in every mode, full too: a goal run acts on the owner's desktop (owner
 * answer 2, 2026-12-05); a build stays held, as tasks.build does ("no, keep it held"), and so does a plugins import,
 * so a Keep going window (mode full) starts neither unasked (design 08-permissions).
 */
const ALWAYS_HELD: readonly string[] = [CHAT_COMPUTER_GOAL.command, CHAT_BUILD.command, CHAT_PLUGINS_IMPORT.command];

/** What the gate decides: run the write, hold it for the owner's confirm, or refuse it. */
export type GateDecision = { outcome: "run" } | { outcome: "hold" } | { outcome: "refuse"; reason: typeof AGENT_WRITE_IN_CHAT | typeof CHAT_WRITE_DENIED };

/**
 * The gate, a pure function: a typed command runs; an agent write in a chat turn is refused, but the chat's writes
 * (`chat_tool` add_task for the command `task add`, plugins_import for `plugins import`, suggestion_answer for
 * `suggestions answer`, computer_goal for `computer run`, appearance_set for `appearance set`, call_write for
 * `call write`: CHAT_WRITES); call_write of no capability or of one on CHAT_DENIED is refused in every mode; any other
 * agent write, and those, is held in `ask_all`, held when it cannot be undone in `ask_irreversible` (a command or
 * capability that declares no `reversible` counts as irreversible), and runs in `full`; an ALWAYS_HELD command is held
 * in every mode, and so is a call_write of any schedules.* capability but schedules.draft and schedules.improve, which
 * store nothing and run in every mode; any other call_write is held in `full` unless its capability declares
 * `without_asking`.
 */
export function permissionGate(i: {
  mode: PermissionMode; reversible: boolean | undefined; origin: WriteOrigin; in_chat_turn: boolean; command?: string; chat_tool?: string; capability?: string;
  without_asking?: boolean;
}): GateDecision {
  if (i.origin === "human_command") return { outcome: "run" };
  const chatWrite = CHAT_WRITES.some((w) => i.chat_tool === w.tool && i.command === w.command);
  if (i.in_chat_turn && !chatWrite) return { outcome: "refuse", reason: AGENT_WRITE_IN_CHAT };
  if (i.command === CHAT_CALL_WRITE.command && (i.capability === undefined || CHAT_DENIED.includes(i.capability))) return { outcome: "refuse", reason: CHAT_WRITE_DENIED };
  if (storesNothing(i.command, i.capability)) return { outcome: "run" };
  const hold = i.mode === "ask_all" || (i.mode === "ask_irreversible" && i.reversible !== true) || (i.command !== undefined && ALWAYS_HELD.includes(i.command))
    || (i.command === CHAT_CALL_WRITE.command && i.capability !== undefined && i.capability.startsWith("schedules."))
    || (i.mode === "full" && i.command === CHAT_CALL_WRITE.command && i.without_asking !== true);
  return { outcome: hold ? "hold" : "run" };
}

/** The schedule capabilities that store nothing (a draft and an improvement only answer): call_write runs them in every mode, with no stored row. */
const SCHEDULE_NO_STORE: readonly string[] = ["schedules.draft", "schedules.improve"];
function storesNothing(command: string | undefined, capability: string | undefined): boolean {
  return command === CHAT_CALL_WRITE.command && capability !== undefined && SCHEDULE_NO_STORE.includes(capability);
}

/** The mode in force, read from the store's overrides at each write (never a process cache); none, or a bad one, is the default. */
export async function readPermissionMode(store: Pick<FactoryStore, "listSettingOverrides">, now?: Date): Promise<PermissionMode> {
  const rows = (await store.listSettingOverrides()).filter((r) => r.project === "");
  const json = rows.find((r) => r.key === "permission_mode")?.value;
  let value: unknown = null;
  try {
    value = json === undefined ? null : JSON.parse(json);
  } catch { /* a bad stored value reads as the default */ }
  const stored = PERMISSION_MODES.find((m) => m === value) ?? (permissionMode.default as PermissionMode);
  // A timed window (design 08-permissions, permission_window): its mode until its end, then the stored mode again.
  const window = now === undefined ? null : windowOfJson(rows.find((r) => r.key === "permission_window")?.value);
  return window !== null && now!.getTime() < Date.parse(window.ends_at) ? window.mode : stored;
}

/** One write to authorize: the command table's name (`merge`), its arguments, who wrote it, and the key that makes it the same write again. */
export interface WriteRequest {
  command: string;
  args: readonly string[];
  actor: UserId;
  origin: WriteOrigin;
  in_chat_turn: boolean;
  /** The chat tool that asks for the write in a chat turn: only the pairs of CHAT_WRITES pass the gate there. */
  chat_tool?: string;
  /** For `call write`: the capability it runs, and whether its declaration says it can be undone (absent: it cannot). */
  capability?: string;
  reversible?: boolean;
  /** For `call write`: the capability declares it may run in `full` without the owner's confirm (absent: it is held). */
  without_asking?: boolean;
  key: string;
  reads_secret?: boolean;
}
export interface WriteGateDeps {
  store: Pick<FactoryStore, "listSettingOverrides" | "holdWrite" | "recordAgentWrite">;
  scanner: Pick<EgressScanner, "scan">;
  /** The injected clock's time, which the permission window is read at; absent, no window applies. */
  now?: () => Date;
}
export type WriteDecision =
  | { outcome: "run"; mode: PermissionMode }
  | { outcome: "held"; mode: PermissionMode; id: string; reply: string }
  | { outcome: "refused"; reason: string; why: string; reply: string };

/** The guards, then the mode read now, then the gate; a held write is stored once and answered with `confirm <id>`. */
export async function authorizeWrite(d: WriteGateDeps, w: WriteRequest): Promise<WriteDecision> {
  const refused = (reason: string, why: string): WriteDecision => ({ outcome: "refused", reason, why, reply: `\`${w.command}\` was refused: ${why}` });
  if (w.reads_secret ?? SECRET_COMMANDS.includes(w.command)) return refused(SECRET_READ, "it reads a secret");
  if (!(await d.scanner.scan("tool_result", [w.command, ...w.args].join(" "))).clean) return refused(EGRESS_BLOCKED, "the leak scanner flagged it, so nothing of it was stored and nothing changed");
  const mode = await readPermissionMode(d.store, d.now?.());
  const reversible = w.capability !== undefined ? w.reversible : COMMAND_TABLE.find((c) => c.name === w.command)?.reversible;
  const gate = permissionGate({
    mode, reversible, origin: w.origin, in_chat_turn: w.in_chat_turn, command: w.command,
    ...(w.chat_tool !== undefined && { chat_tool: w.chat_tool }), ...(w.capability !== undefined && { capability: w.capability }),
    ...(w.without_asking !== undefined && { without_asking: w.without_asking }),
  });
  if (gate.outcome === "refuse") {
    return refused(gate.reason, gate.reason === CHAT_WRITE_DENIED
      ? `the chat may never run ${w.capability ?? "a write with no capability"}, in any permission mode; the owner does it on its page or with the CLI`
      : "an agent may not write from a chat turn; type the command instead");
  }
  const row = { key: w.key, command: w.command, args: w.args, actor: w.actor, mode };
  if (gate.outcome === "run" && w.origin === "agent" && !storesNothing(w.command, w.capability)) await d.store.recordAgentWrite(row);
  if (gate.outcome === "run") return { outcome: "run", mode };
  const { write } = await d.store.holdWrite(row);
  return { outcome: "held", mode: write.mode, id: write.id, reply: `\`${w.command}\` is held under permission_mode ${write.mode}: confirm it with \`confirm ${write.id}\`` };
}
