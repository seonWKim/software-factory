// Chat messages (docs/plugins/llm-provider.md): the store methods of ChatMessageStore over controller_chat_messages
// (src/state/migrations/20261126T1200-state-chat-sessions), controller_chat_spend (design 04-chat-agent,
// src/state/migrations/20261126T1300-state-chat-spend; its kind, design 06-spend, 20261127T1000-state-coordinator-spend)
// and controller_chat_turns (design 04-chat-agent,
// src/state/migrations/20261126T1400-state-chat-turns), kept out of sql-factory-store.ts so that file stays within
// its line budget. Store data only: no model call, no sync plugin. A user message's images are written in the same
// append transaction into controller_attachments (attachments.ts, design 04-chat-agent) and read back with it; an
// append that replaces a turn removes it and its images in that transaction too.

import type { Timestamp } from "../../../shared/types.js";
import type { ChatSpend } from "../../../core/spend.js";
import { CHAT_TURN_PHASES, CONTINUABLE_REASONS, type ChatMessageRecord, type ChatTrajectory, type ChatTurnWithTrajectory, type ChatSpendKind, type ChatTurnPhase, type ChatTurnRecord, type ChatTurnStatus, type NewChatMessage } from "../../../interfaces/factory-store.js";
import { CHECK_SESSION_PREFIX, FACTORY_THREAD, type ChatAppendNext, type ChatSessionRecord } from "../../../shared/stores/chat.js";
import type { LLMToolCall } from "../../../shared/llm-provider.js";
import type { Row, SqlDriver, SqlExecutor } from "../../../state/index.js";
import { insertChatImages, listChatImages } from "./attachments.js";
import { removed } from "./chat-removal.js";
import { insertOnce } from "./store-steps.js";

const INSERT = `INSERT INTO controller_chat_messages (session_id, seq, role, content, tool_calls, tool_call_id, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

/** Thrown inside the transaction to roll back the batch when one of its seqs is taken. */
class SeqTaken extends Error {}

/** Whether the session holds `m` (a user message, with the same images) at `from` or later. */
async function holds(tx: SqlExecutor, session_id: string, m: NewChatMessage, from: number): Promise<boolean> {
  const rows = await tx.all("SELECT seq FROM controller_chat_messages WHERE session_id = ? AND seq >= ? AND role = ? AND content = ? ORDER BY seq", [session_id, from, m.role, m.content]);
  const sent = (m.images ?? []).map((i) => i.data).sort().join();
  for (const r of rows) {
    const images = await tx.all("SELECT data FROM controller_attachments WHERE chat_session_id = ? AND chat_seq = ?", [session_id, Number(r.seq)]);
    if (images.map((i) => String(i.data)).sort().join() === sent) return true;
  }
  return false;
}

/**
 * Every message in one transaction; a seq the session already has (or twice in the batch) refuses all: false, nothing
 * written. With `next` (ChatAppendNext) the batch is moved, its order kept, to the seqs after the session's newest
 * message. That seq is read under the transaction's write lock, so no other appender, in this process or another, can
 * take it before the insert; it is read before `replace` removes anything, so a removed message's seq is not used again.
 * A chat the owner removed takes no message: false.
 */
export async function appendChatMessages(db: SqlDriver, session_id: string, messages: readonly NewChatMessage[], at: Timestamp, next?: ChatAppendNext): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      if (await removed(tx, session_id)) return false;
      let batch = messages;
      if (next !== undefined && messages.length > 0) {
        if (next.once_from !== undefined && (await holds(tx, session_id, messages[0]!, next.once_from))) return false;
        const [last] = await tx.all("SELECT MAX(seq) AS seq FROM controller_chat_messages WHERE session_id = ?", [session_id]);
        const free = last?.seq == null ? 0 : Number(last.seq) + 1;
        batch = messages.map((m, i) => ({ ...m, seq: free + i }));
        if (next.replace) {
          const range = [session_id, next.replace.from, next.replace.to];
          await tx.run("DELETE FROM controller_attachments WHERE chat_session_id = ? AND chat_seq >= ? AND chat_seq <= ?", range);
          await tx.run("DELETE FROM controller_chat_messages WHERE session_id = ? AND seq >= ? AND seq <= ?", range);
        }
      }
      for (const m of batch) {
        const tool_calls = m.tool_calls !== undefined && m.tool_calls.length > 0 ? JSON.stringify(m.tool_calls) : null;
        if (!(await insertOnce(db, tx, INSERT, [session_id, m.seq, m.role, m.content, tool_calls, m.tool_call_id ?? null, at]))) throw new SeqTaken();
        if (m.images?.length) await insertChatImages(tx, session_id, m.seq, m.images, at);
      }
      return true;
    });
  } catch (err) {
    if (err instanceof SeqTaken) return false;
    throw err;
  }
}

function rowToMessage(r: Row): ChatMessageRecord {
  return {
    session_id: String(r.session_id), seq: Number(r.seq), role: String(r.role) as ChatMessageRecord["role"], content: String(r.content),
    ...(r.tool_calls != null && { tool_calls: JSON.parse(String(r.tool_calls)) as LLMToolCall[] }),
    ...(r.tool_call_id != null && { tool_call_id: String(r.tool_call_id) }),
    created_at: String(r.created_at) as Timestamp,
  };
}

/** The session's messages in seq order, a user message with its images (bytes too). Read-only. */
export async function listChatMessages(db: SqlDriver, session_id: string): Promise<ChatMessageRecord[]> {
  const rows = await db.all("SELECT * FROM controller_chat_messages WHERE session_id = ? ORDER BY seq", [session_id]);
  const images = await listChatImages(db, session_id);
  return rows.map(rowToMessage).map((m) => (images.has(m.seq) ? { ...m, images: images.get(m.seq)! } : m));
}

const INSERT_SPEND = `INSERT INTO controller_chat_spend (turn_id, session_id, day, cost_usd, tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)`;

/** One turn's spend; false, nothing written, when its turn id is counted already. */
export async function recordChatSpend(db: SqlDriver, s: ChatSpend, at: Timestamp): Promise<boolean> {
  return insertOnce(db, db, INSERT_SPEND, [s.turn_id, s.session_id, s.day, s.cost_usd, s.tokens, at]);
}

/** The spend rows of one kind (`chat` by default: never a coordinator row) of the UTC days `from` to `to`, both inclusive, by day, session and turn id. Read-only. */
export async function listChatSpendBetween(db: SqlExecutor, from: string, to: string, kind: ChatSpendKind = "chat"): Promise<ChatSpend[]> {
  const rows = await db.all("SELECT * FROM controller_chat_spend WHERE kind = ? AND day >= ? AND day <= ? ORDER BY day, session_id, turn_id", [kind, from, to]);
  return rows.map((r) => ({
    turn_id: String(r.turn_id), session_id: String(r.session_id), day: String(r.day), cost_usd: r.cost_usd == null ? null : Number(r.cost_usd), tokens: Number(r.tokens),
  }));
}

const INSERT_TURN = "INSERT INTO controller_chat_turns (turn_id, session_id, status, reason, created_at, finished_at) VALUES (?, ?, 'running', NULL, ?, NULL)";

/** A chat.send turn's row, running, in one transaction; false, nothing written, when its turn id is stored already or the owner removed the chat. */
export async function startChatTurn(db: SqlDriver, turn_id: string, session_id: string, at: Timestamp): Promise<boolean> {
  return db.transaction(async (tx) => !(await removed(tx, session_id)) && insertOnce(db, tx, INSERT_TURN, [turn_id, session_id, at]));
}

/**
 * Ends a running turn in one transaction, its phase cleared and its trajectory set (as JSON; NULL without one) and, on an answered finish only, the ids of its item cards (JSON; NULL without); false
 * when no running turn has this id, so an ended turn keeps its end. A removed chat's turn (one taken as lost) keeps no trajectory.
 */
export async function finishChatTurn(db: SqlDriver, turn_id: string, status: Exclude<ChatTurnStatus, "running">, reason: string | null, at: Timestamp, trajectory?: ChatTrajectory, item_ids?: readonly string[]): Promise<boolean> {
  const sql = "UPDATE controller_chat_turns SET status = ?, reason = ?, finished_at = ?, phase = NULL, trajectory = CASE WHEN session_id IN (SELECT session_id FROM controller_chat_removals) THEN NULL ELSE ? END, item_ids = ? WHERE turn_id = ? AND status = 'running'";
  const stored = trajectory === undefined ? null : JSON.stringify(trajectory);
  const ids = status === "answered" && item_ids !== undefined && item_ids.length > 0 ? JSON.stringify(item_ids) : null;
  return (await db.transaction((tx) => tx.run(sql, [status, reason, at, stored, ids, turn_id]))) > 0;
}

const CONTINUABLE = CONTINUABLE_REASONS.map((r) => `'${r}'`).join(", ");

/**
 * chat.continue's claim (design 04-chat-agent): a failed turn with a continuable reason and a trajectory runs again,
 * its reason and end cleared and its trajectory kept, in one conditional update; false, nothing written, otherwise,
 * so of two Continues of one turn only the first runs it.
 */
export async function resumeChatTurn(db: SqlDriver, turn_id: string): Promise<boolean> {
  const sql = `UPDATE controller_chat_turns SET status = 'running', reason = NULL, finished_at = NULL, phase = NULL
    WHERE turn_id = ? AND status = 'failed' AND reason IN (${CONTINUABLE}) AND trajectory IS NOT NULL`;
  return (await db.transaction((tx) => tx.run(sql, [turn_id]))) > 0;
}

/** One turn with its trajectory (null when it has none), null for an unknown id. Read-only. */
export async function getChatTurn(db: SqlDriver, turn_id: string): Promise<ChatTurnWithTrajectory | null> {
  const [r] = await db.all("SELECT * FROM controller_chat_turns WHERE turn_id = ?", [turn_id]);
  if (r === undefined) return null;
  return { ...turnRecord(r), trajectory: r.trajectory == null ? null : (JSON.parse(String(r.trajectory)) as ChatTrajectory) };
}

const isPhase = (v: unknown): v is ChatTurnPhase => (CHAT_TURN_PHASES as readonly unknown[]).includes(v);

/** Sets a running turn's phase, a conditional update; false, nothing written, when no running turn has this id or the phase is not one of the list. */
export async function setChatTurnPhase(db: SqlDriver, turn_id: string, phase: ChatTurnPhase): Promise<boolean> {
  if (!isPhase(phase)) return false;
  const sql = "UPDATE controller_chat_turns SET phase = ? WHERE turn_id = ? AND status = 'running'";
  return (await db.transaction((tx) => tx.run(sql, [phase, turn_id]))) > 0;
}

/** The newest turns first (insertion order breaks a tie of times), at most `limit`, each with its session's first user message text as `preview` (null without text). Read-only, one transaction. */
export async function listChatTurns(db: SqlDriver, limit: number): Promise<ChatTurnRecord[]> {
  const sql = `SELECT t.*, (SELECT m.content FROM controller_chat_messages m WHERE m.session_id = t.session_id AND m.role = 'user' ORDER BY m.seq LIMIT 1) AS preview
    FROM controller_chat_turns t ORDER BY t.created_at DESC, t.${db.dialect.seq} DESC LIMIT ?`;
  const rows = await db.transaction((tx) => tx.all(sql, [Math.max(0, Math.floor(limit))]));
  return rows.map((r) => ({ ...turnRecord(r), preview: r.preview == null || String(r.preview) === "" ? null : String(r.preview) }));
}

function turnRecord(r: Row): Omit<ChatTurnRecord, "preview"> {
  return {
    turn_id: String(r.turn_id), session_id: String(r.session_id), status: String(r.status) as ChatTurnStatus,
    phase: String(r.status) === "running" && isPhase(r.phase) ? r.phase : null, reason: r.reason == null ? null : String(r.reason),
    created_at: String(r.created_at) as Timestamp, finished_at: r.finished_at == null ? null : (String(r.finished_at) as Timestamp),
    item_ids: r.item_ids == null ? null : (JSON.parse(String(r.item_ids)) as string[]),
  };
}

/**
 * The owner's chats (ChatSessionReads): each session's first user message (`q`) and the time of its newest one, where
 * that first message has words. The list and the count read the same rows. Placeholders: OWNED_ARGS.
 */
const OWNED = `FROM (SELECT session_id, MIN(seq) AS first_seq, MAX(created_at) AS last_at FROM controller_chat_messages WHERE role = 'user' GROUP BY session_id) s
  JOIN controller_chat_messages q ON q.session_id = s.session_id AND q.seq = s.first_seq
  WHERE s.session_id <> ? AND SUBSTR(s.session_id, 1, ${CHECK_SESSION_PREFIX.length}) <> ? AND TRIM(REPLACE(REPLACE(REPLACE(q.content, ?, ''), ?, ''), ?, '')) <> ''`;
const OWNED_ARGS = [FACTORY_THREAD, CHECK_SESSION_PREFIX, "\n", "\r", "\t"];

export async function listChatSessions(db: SqlDriver, limit: number): Promise<ChatSessionRecord[]> {
  const rows = await db.all(`SELECT s.session_id, s.last_at, q.content AS question ${OWNED} ORDER BY s.last_at DESC, s.session_id LIMIT ?`, [...OWNED_ARGS, Math.max(0, Math.floor(limit))]);
  return rows.map((r) => ({ session_id: String(r.session_id), question: String(r.question), last_at: String(r.last_at) as Timestamp }));
}

export async function countChatSessions(db: SqlDriver): Promise<number> {
  const [r] = await db.all(`SELECT COUNT(*) AS n ${OWNED}`, OWNED_ARGS);
  return Number(r?.n ?? 0);
}
