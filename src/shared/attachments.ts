// Attaching an image, a link or text to an item (design 02-attachments). Pure checks and the attach step over an injected store.

import type { Attachment, AttachmentStore, ImageType, NewAttachment } from "./stores/attachments.js";
import type { UserId, WorkItem } from "./types.js";
import { commandPhase, phaseLabel } from "./commands.js";

/** The largest image taken: 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Most chat image IDs one write copies onto an item: a message takes at most this many images (core/attachments.ts). */
export const MAX_CHAT_IMAGE_IDS = 5;

/** The refusal of a `chat_image_ids` value that is not a list of at most MAX_CHAT_IMAGE_IDS non-empty IDs, else null. */
export const chatImageIdsRefusal = (v: unknown, maxIdChars: number): string | null =>
  Array.isArray(v) && v.length <= MAX_CHAT_IMAGE_IDS && v.every((i) => typeof i === "string" && i !== "" && i.length <= maxIdChars)
    ? null : `chat_image_ids must be a list of at most ${MAX_CHAT_IMAGE_IDS} chat image IDs`;

/** The longest URL and label taken. */
const MAX_URL_CHARS = 2000;

const MAX_LABEL_CHARS = 200;

/** The type of an image from its first bytes (png, jpeg, gif, webp), else null. */
export function imageType(b: Uint8Array): ImageType | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/** The refusal of an attachment on an item that is not New, naming where it is; null on a New item. */
export function attachStageRefusal(it: Pick<WorkItem, "stage" | "blocked_on" | "blocked_reason" | "change_ref">): string | null {
  if (it.stage === "NEW") return null;
  return `nothing was attached: attachments are taken only while the item is New or in triage, and it is ${phaseLabel(commandPhase(it))}`;
}

/** The refusal of an image (its first bytes and its size: type, then size), else null. */
export function imageRefusal(bytes: Uint8Array, size = bytes.length): string | null {
  if (imageType(bytes) === null) return "nothing was attached: only a png, jpeg, gif or webp image can be attached, and this file is none of those";
  if (size > MAX_IMAGE_BYTES) return `nothing was attached: the image is ${(size / 1024 / 1024).toFixed(1)} MB, and the largest taken is 5 MB`;
  return null;
}

/** A file name as stored and shown: its last path part, at most MAX_LABEL_CHARS. */
export const baseName = (name: string): string => name.split(/[\\/]/).at(-1)!.slice(0, MAX_LABEL_CHARS);

/** The refusal of a link's URL and label (http or https only, lengths), else null. */
export function linkRefusal(url: string, label: string | null): string | null {
  let scheme = "";
  try {
    scheme = new URL(url).protocol;
  } catch {
    scheme = "";
  }
  if (scheme !== "http:" && scheme !== "https:") return "nothing was attached: only an http or https URL can be attached";
  if (url.length > MAX_URL_CHARS) return `nothing was attached: the URL is longer than ${MAX_URL_CHARS} characters`;
  if (label !== null && label.length > MAX_LABEL_CHARS) return `nothing was attached: the label is longer than ${MAX_LABEL_CHARS} characters`;
  return null;
}

/**
 * What `attach` stores: an image's bytes and file name, or a link with an optional label. `size`: a file over the
 * limit, sent as its first bytes only (the CLI and the page never read or send the rest); it is refused for its size.
 */
export type AttachInput = { kind: "image"; bytes: Uint8Array; name: string; size?: number } | { kind: "link"; url: string; label: string | null };

/** The egress scan `attach` runs on a link's text (structurally the EgressScanner's `scan`). */
interface TextScanner {
  scan(channel: "comment", content: string): Promise<{ clean: true } | { clean: false; findings: readonly { rule: string }[] }>;
}

export interface AttachDeps {
  store: Pick<AttachmentStore, "addAttachment">;
  scanner: TextScanner;
  newId: () => string;
}

/**
 * One attachment on `item` by `by`: the stage, then the image's type and size or the link's scheme and egress scan,
 * then the store's conditional insert (which refuses an item that left New meanwhile). Every refusal stores nothing.
 */
export async function attach(d: AttachDeps, item: WorkItem, input: AttachInput, by: UserId): Promise<{ attachment: Attachment } | { refuse: string }> {
  const stage = attachStageRefusal(item);
  if (stage) return { refuse: stage };
  const base = { id: `at_${d.newId()}`, work_item_id: item.id, created_by: by };
  let row: NewAttachment;
  if (input.kind === "image") {
    const bad = imageRefusal(input.bytes, Math.max(input.size ?? 0, input.bytes.length));
    if (bad) return { refuse: bad };
    if (input.size !== undefined && input.size !== input.bytes.length) return { refuse: "nothing was attached: the image's bytes are incomplete" };
    const name = baseName(input.name);
    row = { ...base, kind: "image", media_type: imageType(input.bytes), data: Buffer.from(input.bytes).toString("base64"), size_bytes: input.bytes.length, name, url: null, label: null };
  } else {
    const url = input.url.trim(), label = input.label?.trim() || null;
    const bad = linkRefusal(url, label);
    if (bad) return { refuse: bad };
    const scan = await d.scanner.scan("comment", [url, label ?? ""].join("\n"));
    if (!scan.clean) return { refuse: `nothing was attached: the link was blocked by the leak scanner (\`${scan.findings.map((f) => f.rule).join(",")}\`)` };
    row = { ...base, kind: "link", media_type: null, data: null, size_bytes: null, name: null, url, label };
  }
  const stored = await d.store.addAttachment(row);
  return stored ? { attachment: stored } : { refuse: "nothing was attached: the item left triage before it was stored" };
}
