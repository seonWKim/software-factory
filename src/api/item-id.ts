// The short ID of a work item in a read (design 04-chat-status): the owner sees and types `4a049fe8`, so the registry
// turns it into the full ID before any GET capability of one item runs, and no capability looks for itself. Code outside
// src/api/ is imported inside the function, as registry.ts asks.

import type { ServerDeps } from "../ui/server.js";
import type { Declared } from "./registry.js";

/** A short ID: fewer hex characters than a full ID's 32, `wi_` optional. */
const SHORT = /^(?:wi_)?[0-9a-f]{1,31}$/;

/** The input field that names the one work item a GET capability reads; undefined when it reads none by ID. */
const itemField = (c: Declared): string | undefined =>
  c.method !== "GET" ? undefined : c.path.startsWith("/api/v1/items/:id") ? "id" : ["item", "work_item_id"].find((f) => Object.hasOwn(c.input.fields, f));

/**
 * The input with its short item ID made full, as `factory task show` reads one (resolveItem). An ID of no item stays as
 * it is, for the capability's own 404; one of several items is `ambiguous`, a text that lists them.
 */
export async function withFullItemId(c: Declared, d: Pick<ServerDeps, "store">, input: unknown): Promise<{ input: unknown } | { ambiguous: string }> {
  const field = itemField(c), token = field && (input as Record<string, unknown>)[field];
  if (field === undefined || typeof token !== "string" || !SHORT.test(token)) return { input };
  const { resolveItem } = await import("../core/local-cli-refs.js");
  const found = await resolveItem(d.store, token);
  if ("id" in found) return { input: { ...(input as object), [field]: found.id } };
  return found.lines.length > 1 ? { ambiguous: found.lines.join("\n") } : { input };
}
