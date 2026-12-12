// Attachments (design 02-attachments): the AttachmentStore methods over `controller_attachments`, as
// SqlAttachmentStore, which SqlFactoryStore extends, so these methods add no line to sql-factory-store.ts's budget.
// The insert is conditional on the item's stage being NEW in the same statement, so an item that left triage
// between the caller's check and the write gets nothing stored. An image's bytes are stored as base64 text. A chat
// image (design 04-chat-agent) is a row with no work item (`work_item_id` empty) that belongs to the user message of
// a chat turn (`chat_session_id`, `chat_seq`): written in that turn's append (chat.ts), read back by session.

import { createHash } from "node:crypto";
import type { Attachment, AttachmentStore, ChatImage, ImageType, NewAttachment } from "../../../shared/stores/attachments.js";
import type { Timestamp, UserId, WorkItemId } from "../../../shared/types.js";
import type { Row, SqlDriver, SqlExecutor } from "../../../state/index.js";
import { SqlSkillDraftStore } from "./skill-drafts.js";

const COLUMNS = "id, work_item_id, kind, media_type, data, size_bytes, name, url, label, created_by, created_at";
const text = (v: unknown) => (v == null ? null : String(v));

const rowToAttachment = (r: Row): Attachment => ({
  id: String(r.id), work_item_id: String(r.work_item_id) as WorkItemId, kind: String(r.kind) as Attachment["kind"],
  media_type: text(r.media_type) as ImageType | null, data: text(r.data), size_bytes: r.size_bytes == null ? null : Number(r.size_bytes),
  name: text(r.name), url: text(r.url), label: text(r.label), created_by: String(r.created_by) as UserId, created_at: String(r.created_at) as Timestamp,
});

const CHAT_COLUMNS = "id, work_item_id, kind, media_type, data, size_bytes, name, created_by, created_at, chat_session_id, chat_seq";

const rowToChatImage = (r: Row): ChatImage => ({
  id: String(r.id), name: String(r.name), media_type: String(r.media_type) as ImageType, data: String(r.data),
  size_bytes: Number(r.size_bytes), created_by: String(r.created_by) as UserId,
});

const INSERT_CHAT = `INSERT INTO controller_attachments (${CHAT_COLUMNS}) VALUES (?, '', 'image', ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Stores a turn's checked images when it starts: the session and no seq yet, so a write in the turn can read them by ID. */
export async function storeChatImages(db: SqlDriver, session_id: string, images: readonly ChatImage[], at: Timestamp): Promise<void> {
  await db.transaction(async (tx) => {
    for (const i of images) await tx.run(INSERT_CHAT, [i.id, i.media_type, i.data, i.size_bytes, i.name, i.created_by, at, session_id, null]);
  });
}

/** Removes the images of a turn that stored no message (those still with no seq). */
export async function dropChatImages(db: SqlDriver, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.transaction((tx) => tx.run(`DELETE FROM controller_attachments WHERE chat_seq IS NULL AND chat_session_id IS NOT NULL AND id IN (${ids.map(() => "?").join(", ")})`, [...ids]));
}

/** Gives a turn's user message's images (session, seq), in order, their seq inside the turn's append transaction; one not stored at the turn's start is written now. */
export async function insertChatImages(tx: SqlExecutor, session_id: string, seq: number, images: readonly ChatImage[], at: Timestamp): Promise<void> {
  for (const i of images) {
    if ((await tx.run("UPDATE controller_attachments SET chat_seq = ? WHERE id = ? AND chat_session_id = ? AND chat_seq IS NULL", [seq, i.id, session_id])) === 1) continue;
    await tx.run(INSERT_CHAT, [i.id, i.media_type, i.data, i.size_bytes, i.name, i.created_by, at, session_id, seq]);
  }
}

/** A chat session's images with their bytes by the seq of their message, each message's in the order sent. Read-only. */
export async function listChatImages(db: SqlDriver, session_id: string): Promise<Map<number, ChatImage[]>> {
  const rows = await db.all(`SELECT ${CHAT_COLUMNS} FROM controller_attachments WHERE chat_session_id = ? AND chat_seq IS NOT NULL ORDER BY chat_seq, ${db.dialect.seq}`, [session_id]);
  const by = new Map<number, ChatImage[]>();
  for (const r of rows) {
    const seq = Number(r.chat_seq);
    by.set(seq, [...(by.get(seq) ?? []), rowToChatImage(r)]);
  }
  return by;
}

/** AttachmentStore over a SqlDriver; `attachStamp` is the store's injected Clock's time. */
export class SqlAttachmentStore extends SqlSkillDraftStore implements AttachmentStore {
  constructor(db: SqlDriver, private readonly attachStamp: () => Timestamp) {
    super(db, attachStamp);
  }

  addAttachment(a: NewAttachment): Promise<Attachment | null> {
    return this.db.transaction(async (tx) => {
      const [known] = await tx.all(`SELECT ${COLUMNS} FROM controller_attachments WHERE id = ?`, [a.id]);
      if (known) return rowToAttachment(known);
      const added = await tx.run(
        `INSERT INTO controller_attachments (${COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM controller_work_items WHERE id = ? AND stage = 'NEW')`,
        [a.id, a.work_item_id, a.kind, a.media_type, a.data, a.size_bytes, a.name, a.url, a.label, a.created_by, this.attachStamp(), a.work_item_id],
      );
      if (added !== 1) return null;
      const [row] = await tx.all(`SELECT ${COLUMNS} FROM controller_attachments WHERE id = ?`, [a.id]);
      return rowToAttachment(row!);
    });
  }

  async listAttachments(work_item_id: WorkItemId): Promise<Attachment[]> {
    return (await this.db.all(`SELECT ${COLUMNS} FROM controller_attachments WHERE work_item_id = ? ORDER BY created_at, id`, [work_item_id])).map(rowToAttachment);
  }

  async getChatImages(ids: readonly string[]): Promise<ChatImage[]> {
    if (ids.length === 0) return [];
    const rows = await this.db.all(`SELECT ${CHAT_COLUMNS} FROM controller_attachments WHERE chat_session_id IS NOT NULL AND id IN (${ids.map(() => "?").join(", ")})`, [...ids]);
    const by = new Map(rows.map((r) => [String(r.id), rowToChatImage(r)]));
    return ids.flatMap((id) => by.get(id) ?? []);
  }

  storeChatImages(session_id: string, images: readonly ChatImage[]): Promise<void> { return storeChatImages(this.db, session_id, images, this.attachStamp()); }

  dropChatImages(ids: readonly string[]): Promise<void> { return dropChatImages(this.db, ids); }

  copyChatImages(work_item_id: WorkItemId, ids: readonly string[], by: UserId): Promise<Attachment[] | null> {
    return this.db.transaction(async (tx) => {
      const copies: Attachment[] = [];
      for (const chatId of ids) {
        const [src] = await tx.all(`SELECT ${CHAT_COLUMNS} FROM controller_attachments WHERE id = ? AND chat_session_id IS NOT NULL`, [chatId]);
        if (!src) return null;
        const image = rowToChatImage(src);
        const id = `at_${createHash("sha256").update(`${work_item_id}:${chatId}`).digest("hex").slice(0, 32)}`;
        const [known] = await tx.all(`SELECT ${COLUMNS} FROM controller_attachments WHERE id = ? AND work_item_id = ?`, [id, work_item_id]);
        if (!known) {
          const added = await tx.run(
            `INSERT INTO controller_attachments (${COLUMNS}) SELECT ?, ?, 'image', ?, ?, ?, ?, NULL, NULL, ?, ? WHERE EXISTS (SELECT 1 FROM controller_work_items WHERE id = ? AND stage = 'NEW')`,
            [id, work_item_id, image.media_type, image.data, image.size_bytes, image.name, by, this.attachStamp(), work_item_id],
          );
          if (added !== 1) return null;
        }
        const [row] = await tx.all(`SELECT ${COLUMNS} FROM controller_attachments WHERE id = ?`, [id]);
        copies.push(rowToAttachment(row!));
      }
      return copies;
    });
  }

  async getChatImage(id: string): Promise<ChatImage | null> {
    const [row] = await this.db.all(`SELECT ${CHAT_COLUMNS} FROM controller_attachments WHERE id = ? AND chat_session_id IS NOT NULL`, [id]);
    return row ? rowToChatImage(row) : null;
  }
}
