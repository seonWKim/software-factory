// Store contract types of the chat's messages (design 04-chat-agent), kept out of src/interfaces/factory-store.ts for its line budget.

import type { Timestamp } from "../types.js";

/**
 * An append at the session's next free seqs, found in the write itself: the batch's own seqs give only its order.
 * `replace` (chat.send's replace_last_turn) also removes the messages of those seqs, both inclusive, and their images.
 * `once_from` refuses (false, nothing written) a batch whose first message, with its images, the session already holds
 * at that seq or later: the same turn sent twice is stored once.
 */
export interface ChatAppendNext { replace?: { from: number; to: number }; once_from?: number }

/** The id of the one Factory thread, where the coordinator answers (src/core/factory-thread.ts). */
export const FACTORY_THREAD = "cs_factory";

/** A session id that starts like this holds an automated check's questions (.claude/agents/chat-vs-session.md), not the owner's. */
export const CHECK_SESSION_PREFIX = "check_";

/** The turn a chat's held write belongs to: every chat write's key ends in its turn id, some with a count after it. */
export const chatTurnOf = (write_key: string): string | undefined => /ct_[0-9a-f-]+/.exec(write_key)?.[0];

/** One chat of the owner's: its first message and when the owner last wrote in it. */
export interface ChatSessionRecord { session_id: string; question: string; last_at: Timestamp }

/**
 * The owner's chats: the sessions whose first user message has words, without the Factory thread and the automated
 * checks' sessions. `last_at` is the owner's newest message, so a notice another writer appends moves no chat.
 * Both are read-only.
 */
export interface ChatSessionReads {
  /** Newest first by `last_at` (session_id breaks a tie), at most `limit`. */
  listChatSessions(limit: number): Promise<ChatSessionRecord[]>;
  /** How many there are, whatever a list's limit. */
  countChatSessions(): Promise<number>;
}

/** What a removal did: nothing on `already_removed`, `running` (a turn of the chat is being answered) and `unknown` (nothing is stored under the id). */
export type ChatRemoval = "removed" | "already_removed" | "running" | "unknown";

/** A turn that has said running for this long lost its process (a restart ended it), so it no longer blocks a removal. */
export const CHAT_TURN_LOST_MS = 60 * 60_000;

/**
 * Removing a chat (design 04-chat-agent): its messages, images, stopped turns' messages and unconfirmed held writes go
 * in one transaction; its turns' rows and its spend stay. After it no append and no turn start of that session writes.
 */
export interface ChatSessionRemoval {
  removeChatSession(session_id: string): Promise<ChatRemoval>;
  /** Whether the owner removed this chat. Read-only. */
  isChatRemoved(session_id: string): Promise<boolean>;
}
