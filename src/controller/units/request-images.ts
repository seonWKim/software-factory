// The images of a top-level work request (design 05-slack-intake): fetched through the source and stored on the new
// item with the shared `attach` (design 02-attachments). Kept in the controller engine, not in the intake unit, so
// the unit reaches core/attachments through its engine (RFC 0023 R1: a feature imports only kernel and its engine).

import { createHash } from "node:crypto";
import { MAX_IMAGE_BYTES, attach, imageRefusal } from "../../shared/attachments.js";
import { IMAGE_TYPES } from "../../shared/stores/attachments.js";
import type { ControllerEvent, Ctx } from "./context.js";

type ItemRequested = Extract<ControllerEvent, { kind: "item_requested" }>;
type SourceFile = NonNullable<ItemRequested["files"]>[number];
type Store = Ctx["k"]["d"]["store"];
type Item = Awaited<ReturnType<Store["createWorkItem"]>>["item"];
type UserId = Parameters<Store["createWorkItem"]>[0]["requester_id"];
/** A work request's image, fetched and checked (png, jpeg, gif or webp, at most 5 MB), not yet stored. */
export type Fetched = { file: SourceFile; bytes: Uint8Array };

/** The most image files of one message fetched (design 05-slack-intake); any beyond are not attached. */
export const MAX_REQUEST_IMAGES = 5;

/**
 * The image files of a top-level work request, each fetched once through its source's `downloadFile`, which holds
 * the credentials: at most MAX_REQUEST_IMAGES, only a png, jpeg, gif or webp of at most 5 MB.
 * `missed`: a file was not fetched (beyond the fifth, a failed download, a missing scope, another type, too large).
 */
export async function fetchRequestImages(c: Ctx, e: ItemRequested): Promise<{ got: Fetched[]; missed: boolean }> {
  const files = e.files ?? [];
  const got: Fetched[] = [];
  for (const file of files.slice(0, MAX_REQUEST_IMAGES)) {
    const bytes = await download(c, e, file);
    if (bytes) got.push({ file, bytes });
  }
  return { got, missed: got.length < files.length };
}

/** One image's bytes, or null (logged with the file's ID and the error code, never its URL). */
async function download(c: Ctx, e: ItemRequested, file: SourceFile): Promise<Uint8Array | null> {
  const adapter = c.k.byType.get(e.source.type);
  const where = { source_id: e.source.id, file_id: file.id };
  if (!adapter?.downloadFile || !(IMAGE_TYPES as readonly string[]).includes(file.mimetype) || file.size > MAX_IMAGE_BYTES) {
    c.k.d.log.warn("request image not fetched", { ...where, mimetype: file.mimetype, size: file.size });
    return null;
  }
  try {
    const bytes = await adapter.downloadFile(file, MAX_IMAGE_BYTES);
    if (imageRefusal(bytes) === null) return bytes;
    c.k.d.log.warn("request image not an image of a taken type, or too large", where);
  } catch (err) {
    c.k.d.log.warn("request image download failed", { ...where, error: err instanceof Error ? err.message : "unknown" });
  }
  return null;
}

/**
 * Stores each fetched image on the new item with the shared `attach`, as the requester, under an ID from its place
 * in the message, the item and the file, so the images keep the message's order and a second store of one returns
 * the first. True when any was refused.
 */
export async function attachRequestImages(c: Ctx, item: Item, got: readonly Fetched[], by: UserId): Promise<boolean> {
  let missed = false;
  for (const [i, { file, bytes }] of got.entries()) {
    const newId = () => `${i}_${createHash("sha256").update(`${item.id}:${file.id}`).digest("hex").slice(0, 24)}`;
    const r = await attach({ store: c.k.d.store, scanner: c.k.d.scanner, newId }, item, { kind: "image", bytes, name: file.name }, by);
    if ("refuse" in r) {
      missed = true;
      c.k.d.log.warn("request image not attached", { work_item_id: item.id, file_id: file.id, reason: r.refuse });
    }
  }
  return missed;
}
