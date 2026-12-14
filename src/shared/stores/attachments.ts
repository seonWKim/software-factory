// Store contract types split out of src/core/attachments.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Timestamp, UserId, WorkItemId } from "../types.js";

/** The image types an attachment may have, found from the file's first bytes, never from its name. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

export type ImageType = (typeof IMAGE_TYPES)[number];

export interface Attachment {
  id: string;
  work_item_id: WorkItemId;
  kind: "image" | "link";
  /** An image's type; null for a link. */
  media_type: ImageType | null;
  /** An image's bytes, base64; null for a link. */
  data: string | null;
  /** An image's size in bytes; null for a link. */
  size_bytes: number | null;
  /** An image's file name as given (no folder); null for a link. */
  name: string | null;
  /** A link's http or https URL; null for an image. */
  url: string | null;
  /** A link's optional label. */
  label: string | null;
  created_by: UserId;
  created_at: Timestamp;
}

export type NewAttachment = Omit<Attachment, "created_at">;

/**
 * A chat message's image, checked: its type from its first bytes, its size, its bytes (base64) and who sent it. It is
 * stored in `controller_attachments` with the user message of its turn (session and seq), with no work item.
 */
export interface ChatImage {
  id: string;
  name: string;
  media_type: ImageType;
  data: string;
  size_bytes: number;
  created_by: UserId;
}

export interface AttachmentStore {
  /**
   * Stores `a` only while its item's stage is NEW, in one conditional insert: null when the item is gone or past
   * triage, and nothing is stored. An ID already stored returns the stored row.
   */
  addAttachment(a: NewAttachment): Promise<Attachment | null>;
  /** The item's attachments, oldest first, images with their bytes. */
  listAttachments(work_item_id: WorkItemId): Promise<Attachment[]>;
  /** One stored chat image with its bytes, or null (unknown, or an item's attachment). Chat images are written with their turn (`appendChatMessages`). */
  getChatImage(id: string): Promise<ChatImage | null>;
  /** The stored chat images with these IDs, in the order asked, with their bytes; an unknown ID is left out. Read-only. */
  getChatImages(ids: readonly string[]): Promise<ChatImage[]>;
  /** Stores a turn's checked images when it starts, with the session and no seq; the turn's append gives them their seq (design 04-chat-agent). */
  storeChatImages(session_id: string, images: readonly ChatImage[]): Promise<void>;
  /** Removes images stored by storeChatImages that never got a seq (the turn stored no message). Ones with a seq stay. */
  dropChatImages(ids: readonly string[]): Promise<void>;
  /**
   * Copies stored chat images onto item `work_item_id` as new attachment rows (new `at_` IDs, the same on a repeat, so a
   * retry adds none), only while the item is NEW, in one transaction: null when an image is unknown or the item is gone or
   * past triage, and nothing is stored. The chat images stay with their message.
   */
  copyChatImages(work_item_id: WorkItemId, ids: readonly string[], by: UserId): Promise<Attachment[] | null>;
}

/** The `at` detail of added context: a `revise_queued` state change on a New or in-triage item (design 02-attachments). */
export const AT_TRIAGE = "triage";

/**
 * Every context the owner added to the item while it was New or in triage, oldest first, from its state changes: a
 * queued `/revise`'s feedback, and the note of a `/retry` that sent the item back to triage to re-check its premise
 * (design 02-attachments, 2026-12-11).
 */
export function addedContext(changes: readonly { reason: string; detail: Readonly<Record<string, unknown>> | null }[]): string[] {
  return changes.flatMap((c) => {
    if (c.reason === "revise_queued" && c.detail?.at === AT_TRIAGE && typeof c.detail.feedback === "string") return [c.detail.feedback];
    return c.reason === "retry_requested" && c.detail?.premise_recheck === true && typeof c.detail.note === "string" ? [c.detail.note] : [];
  });
}

/** One line naming a stored attachment, as the CLI and the dashboard say it. */
export function attachmentLine(a: Attachment): string {
  return a.kind === "image"
    ? `${a.id}: image ${a.name ?? ""} (${a.media_type}, ${Math.ceil((a.size_bytes ?? 0) / 1024)} KB)`
    : `${a.id}: link ${a.url}${a.label ? ` (${a.label})` : ""}`;
}
