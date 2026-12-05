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
}
