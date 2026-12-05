// Attachments (design 02-attachments): images and links the owner adds to a New or in-triage item, kept in the
// controller store (`controller_attachments`), never in the repository or a sandbox working tree. The CLI
// (`factory attach`) and the dashboard's Attach dialog both store through `attach`, so their refusals are the same.
// The egress scanner reads text only: a link's URL and label are scanned, an image's bytes are not. A chat message's
// images (design 04-chat-agent) are rows of the same table that belong to a chat turn instead of an item: checked by
// `chatImages`, stored with the turn's messages, and scanned as the text inside them (`imageText`) before the model.

import type { AuthProvider } from "../shared/auth-provider.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import { commandPhase, phaseLabel } from "../shared/commands.js";
import { cliName, resolveItem } from "./local-cli.js";
import type { UserId } from "../shared/types.js";
import type { ChatImage } from "../shared/stores/attachments.js"; import { attachmentLine } from "../shared/stores/attachments.js"; import { type AttachDeps, MAX_IMAGE_BYTES, attach, baseName, imageType } from "../shared/attachments.js";

/** The most images one chat message takes. */
export const MAX_CHAT_IMAGES = 5;

/** A chat message's image as a client sends it: its file name and its bytes, base64. */
export interface ChatImageInput {
  name: string;
  data: string;
}

/** A stored chat image as a page reads it: everything but its bytes. */
export type ChatImageRef = Omit<ChatImage, "data" | "created_by">;

/**
 * A chat message's images, checked in order: at most MAX_CHAT_IMAGES, then each one's bytes (base64), type (png,
 * jpeg, gif or webp, from its first bytes) and size (5 MB). The first problem refuses the whole message, naming the file.
 */
export function chatImages(inputs: readonly ChatImageInput[], by: UserId, newId: () => string): { images: ChatImage[] } | { refuse: string } {
  const images: ChatImage[] = [];
  for (const [i, input] of inputs.entries()) {
    const name = baseName(input.name) || "image";
    const no = (why: string) => ({ refuse: `Nothing was sent: “${name}” ${why}` });
    if (i >= MAX_CHAT_IMAGES) return no(`is image ${i + 1}, and a message takes at most ${MAX_CHAT_IMAGES}.`);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.data)) return no("did not arrive as base64 bytes.");
    const bytes = Buffer.from(input.data, "base64");
    const media_type = imageType(bytes);
    if (media_type === null) return no("is not a png, jpeg, gif or webp image.");
    if (bytes.length > MAX_IMAGE_BYTES) return no(`is ${(bytes.length / 1024 / 1024).toFixed(1)} MB, and the largest taken is 5 MB.`);
    images.push({ id: `at_${newId()}`, name, media_type, data: input.data, size_bytes: bytes.length, created_by: by });
  }
  return { images };
}

/**
 * The text an image carries, for the egress scan: its file name and every run of printable characters in its bytes
 * (metadata such as a png text chunk or an EXIF comment). Text drawn in the pixels is not read.
 */
export function imageText(image: Pick<ChatImage, "name" | "data">): string {
  const printable = Buffer.from(image.data, "base64").toString("latin1").replace(/[^\x20-\x7e]+/g, "\n");
  return `${image.name}\n${printable}`;
}

/** `factory attach`'s usage line. */
export const ATTACH_USAGE = "usage: factory attach <id> <file> | factory attach <id> --link <url> [label]";

export type AttachArgs = { id: string; file: string } | { id: string; url: string; label: string | null };

/** The parsed arguments, or an error line. */
export function parseAttachArgs(args: readonly string[]): AttachArgs | { error: string } {
  const [id, first, ...rest] = args;
  if (!id || !first) return { error: ATTACH_USAGE };
  if (first === "--link") {
    const [url, ...label] = rest;
    return url ? { id, url, label: label.join(" ").trim() || null } : { error: ATTACH_USAGE };
  }
  return rest.length === 0 ? { id, file: first } : { error: ATTACH_USAGE };
}

export interface AttachCliDeps extends Omit<AttachDeps, "store"> {
  store: Pick<FactoryStore, "findWorkItemIds" | "getWorkItem" | "addAttachment" | "listAttachments">;
  auth: Pick<AuthProvider, "authorize">;
  user: UserId;
  /** A file's size and its first bytes (or all of them, when it is no larger than the image limit). */
  read(path: string): Promise<{ size: number; bytes: Uint8Array }>;
  /** The environment the CLI's name is read from (FACTORY_CLI_NAME, else `factory`), for the hint line. */
  env: Readonly<Record<string, string | undefined>>;
}

/** `factory attach`: the item, the owner check, then `attach`. Exit 0 with the stored line, else 1 with the one refusal. */
export async function runAttach(d: AttachCliDeps, a: AttachArgs): Promise<{ code: number; lines: string[] }> {
  const item = await resolveItem(d.store, a.id);
  if ("lines" in item) return item;
  const allowed = await d.auth.authorize({ user_id: d.user }, "approve_spec", { kind: "work_item", id: item.id });
  if (!allowed.allow) return { code: 1, lines: [`nothing was attached: ${allowed.reason}`] };
  let input: Parameters<typeof attach>[2];
  if ("file" in a) {
    const f = await d.read(a.file).catch(() => null);
    if (!f) return { code: 1, lines: [`nothing was attached: cannot read ${a.file}`] };
    // A file over the limit is read as its first bytes only; `attach` refuses it for its size, after the stage.
    input = { kind: "image", bytes: f.bytes, name: a.file, size: f.size };
  } else {
    input = { kind: "link", url: a.url, label: a.label };
  }
  const r = await attach(d, item, input, d.user);
  if ("refuse" in r) return { code: 1, lines: [r.refuse] };
  return { code: 0, lines: [`attached ${attachmentLine(r.attachment)}`, `the next triage run of ${item.id} reads it; \`${cliName(d.env)} revise ${item.id} <text>\` adds context and starts one`] };
}
