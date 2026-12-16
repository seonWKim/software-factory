// The types of one chat turn (design 04-chat-agent): its deps and its result. Split from chat-agent.ts so the turn's
// step loop (chat-turn-loop.ts) and its entry points (chat-agent.ts) share them without an import cycle.

import type { EgressScanner } from "../shared/egress-scanner.js";
import type { ChatTrajectory, FactoryStore } from "../interfaces/factory-store.js";
import type { LLMProvider } from "../shared/llm-provider.js";
import type { ToolBroker } from "../shared/tool-broker.js";
import type { PluginImport, SuggestionAnswerer, WriteCaller } from "./chat-agent-tools.js";
import type { AppearanceSetter } from "./chat-appearance.js";
import type { RuleRememberer } from "./chat-memory.js";
import type { HeldInTurn } from "./chat-tool-call.js";

export interface ChatDeps {
  /** The chat's messages and spend; with the task methods too (ChatTaskStore), the turn offers add_task. */
  /** With setChatTurnPhase too (chat.send passes the full store), the turn's row holds its phase (writing, reading, adding_task) while it runs. */
  store: Pick<FactoryStore, "listChatMessages" | "appendChatMessages" | "recordChatSpend"> & Partial<Pick<FactoryStore, "addTask" | "storeChatImages" | "dropChatImages" | "getChatImages" | "listSettingOverrides" | "holdWrite" | "recordAgentWrite" | "setChatTurnPhase" | "listChatTurns" | "findWorkItemIds" | "findTaskIds">>;
  llm: LLMProvider;
  /** The chat's broker: the model is offered its read-only tools. */
  broker: ToolBroker;
  scanner: EgressScanner;
  /** The injected clock (prod SystemClock, tests FakeClock): the turn's UTC day. */
  clock: { now(): Date };
  /** A new id per turn, the key of its spend row and add_task's task ID (prod `ct_<uuid>`, tests a counter). */
  newTurnId: () => string;
  /** The plugin import (chat.send binds chatPluginImport); with a store that backs the gate, the turn offers plugins_import. */
  plugins?: PluginImport;
  /** The suggestion answerer (chat.send binds suggestions.answer as the owner); with a store that backs the gate, the turn offers suggestion_answer. */
  suggestions?: SuggestionAnswerer;
  /** The appearance setter (chat.send binds appearance.write as the owner); with a store that backs the gate, the turn offers appearance_set. */
  appearance?: AppearanceSetter;
  /** The rule rememberer (chat.send binds rules.remember as the owner); with a store that backs the gate, the turn offers remember_rule. */
  remember?: RuleRememberer;
  /** The memory block (chat.send binds it when the turn's memory flag is on, chat-memory.ts): added to the system prompt of each model call. Absent: no block, nothing read. */
  memory?: () => Promise<string>;
  /** The stored project key (chat.send binds the settings' resolveProject); with a store that backs the gate and a work item write, the turn offers build_change. */
  project?: () => Promise<string | null>;
  /** The POST capabilities (chat.send binds the registry's as the owner); with a store that backs the gate, the turn offers call_write. */
  writes?: WriteCaller;
}

/** The file names of the images a scan finding kept from the model, in the order sent; on every result. */
type Withheld = { images_withheld?: string[] };

export type ChatTurnResult = (
  /** `held`: the writes the turn held, in call order; absent when it held none. `built`: the work item ID build_change started, absent when none. `shown`: the ids the turn's show_cards calls named, absent when none. `cost_usd`: its spend row's cost, null when a call reported none. */
  | { ok: true; reply: string; cost_usd: number | null; held?: HeldInTurn[]; built?: string; shown?: string[] }
  /**
   * `withheld`: the scanner found something in the message, a tool result or a reply. `model_refused`: the provider
   * refused the call. `model_cut_off`: the answer hit max_tokens. `model_error`: the call failed (stop_reason
   * "error"); `detail` holds the provider's own words (a login, quota or tool problem), scanned and capped at
   * CHAT_DETAIL_MAX characters, absent when it gave none or the scan flagged it. `too_many_steps`: still asking for
   * tools once its tokens reach CHAT_TURN_TOKEN_BUDGET. `seq_taken`: the same turn was stored meanwhile. `stopped`: the
   * turn's signal aborted before its reply ended (only a caller that passes a signal gets it). None stores a message.
   */
  /** `trajectory`: on too_many_steps and model_cut_off only, when the owner's message carried no image (design 04-chat-agent). */
  | { ok: false; reason: ChatFailure | ChatStopped; detail?: string; trajectory?: ChatTrajectory }
) & Withheld;

export type ChatFailure = "withheld" | "model_refused" | "model_cut_off" | "model_error" | "too_many_steps" | "seq_taken";
/** A turn stopped by its caller's signal: kept apart from ChatFailure, whose words the daily chat check names, as that check passes no signal. */
export type ChatStopped = "stopped";

/** The most characters of a provider's error text a failed turn passes on as its `detail`. */
export const CHAT_DETAIL_MAX = 300;
