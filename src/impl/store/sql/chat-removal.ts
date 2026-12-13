// Removing a chat (design 04-chat-agent, "The owner can remove a chat"): the store methods of ChatSessionRemoval over
// the chat's tables and controller_chat_removals (src/state/migrations/20261213T1300-state-chat-removals). chat.ts
// reads `removed` inside its own transactions, so no write after the removal brings a part of the chat back.

import type { Timestamp } from "../../../shared/types.js";
import type { ChatRemoval } from "../../../shared/stores/chat.js";
import type { SqlDriver, SqlExecutor } from "../../../state/index.js";

/** Whether the owner removed this chat. */
export async function removed(q: SqlExecutor, session_id: string): Promise<boolean> {
  return (await q.all("SELECT 1 AS x FROM controller_chat_removals WHERE session_id = ?", [session_id])).length > 0;
}

/** The turn a chat's held write belongs to: every chat write's key ends in its turn id, some with a count after it. */
const turnOf = (write_key: string): string | undefined => /ct_[0-9a-f-]+/.exec(write_key)?.[0];

/**
 * Refuses the turns' held writes nobody confirmed and empties their words. One whose Confirm the page sent already
 * (its command row waits for the controller) still runs, as does every other change the owner confirmed.
 */
async function cancelHeld(tx: SqlExecutor, turns: ReadonlySet<string>): Promise<void> {
  const rows = await tx.all(`SELECT id, write_key FROM controller_held_writes h WHERE status = 'refused'
    OR (status = 'pending' AND NOT EXISTS (SELECT 1 FROM inbound_commands c WHERE c.command_key = 'chat-held:' || h.id))`);
  for (const r of rows) {
    if (turns.has(turnOf(String(r.write_key)) ?? "")) await tx.run("UPDATE controller_held_writes SET status = 'refused', args = '[]' WHERE id = ?", [String(r.id)]);
  }
}

/**
 * One transaction under the write lock, so a turn starts either before it (and refuses it) or after it (and is
 * refused). A turn that started before `running_since` and still says running lost its process: it blocks nothing.
 */
export async function removeChatSession(db: SqlDriver, session_id: string, at: Timestamp, running_since: Timestamp): Promise<ChatRemoval> {
  return db.transaction(async (tx) => {
    if (await removed(tx, session_id)) return "already_removed";
    const turns = await tx.all("SELECT turn_id, status, created_at FROM controller_chat_turns WHERE session_id = ?", [session_id]);
    if (turns.some((t) => String(t.status) === "running" && String(t.created_at) >= running_since)) return "running";
    if (turns.length === 0 && (await tx.all("SELECT 1 AS x FROM controller_chat_messages WHERE session_id = ? LIMIT 1", [session_id])).length === 0) return "unknown";
    await tx.run("INSERT INTO controller_chat_removals (session_id, removed_at) VALUES (?, ?)", [session_id, at]);
    await tx.run("DELETE FROM controller_attachments WHERE chat_session_id = ?", [session_id]);
    await tx.run("DELETE FROM controller_chat_messages WHERE session_id = ?", [session_id]);
    await tx.run("UPDATE controller_chat_turns SET trajectory = NULL WHERE session_id = ?", [session_id]);
    await cancelHeld(tx, new Set(turns.map((t) => String(t.turn_id))));
    return "removed";
  });
}
