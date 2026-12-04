// The activity source paths' one difference from the other POSTs (design 08-activity): a source posting its events or
// steps is not the dashboard, so it has no page origin and no CSRF token. server.ts sends exactly these paths here
// after its Host check (127.0.0.1 or localhost only), and this skips the Origin and CSRF checks of write-routes.ts; the
// body size and JSON checks stay, and the declared capabilities activity.ingest and activity.steps check the pairing
// token in the body. The pending-run path (phase 1 of 2 of local-task-tk_a3f9780f) is a source path too, with no
// capability yet: server.ts's Host check (127.0.0.1 or localhost) comes first, then pendingRun checks the pairing token
// of an enabled source and claims the oldest pending automation run for it; nothing enqueues a run until phase 2.

import { type ApiResult, apiError } from "./api.js";
import { registryOf } from "../api/index.js";
import { registryWrite } from "../api/registry.js";
import { Withholder } from "./withhold.js";
import { tokenHash } from "../identity/passport/token.js";
import type { ServerDeps, UiRequest } from "./server.js";

/** activity.ingest's path. */
export const INGEST_PATH = "/api/v1/activity/ingest";
/** activity.steps' path. */
export const STEPS_PATH = "/api/v1/activity/steps";
/** Where a paired source polls for the next confirmed automation run. */
export const PENDING_RUN_PATH = "/api/v1/automation/pending";
/** The POST paths a source posts to, taken without the Origin and CSRF checks; matched exactly, never as a prefix. */
const SOURCE_PATHS: readonly string[] = [INGEST_PATH, STEPS_PATH, PENDING_RUN_PATH];

/** Whether `path` is one of the source paths, exactly. */
export const isSourcePath = (path: string): boolean => SOURCE_PATHS.includes(path);

/** A source post's answer: 413 for a body over the limit, 400 for one that is not JSON, else its capability's. */
export async function ingest(d: ServerDeps, req: UiRequest, path: string): Promise<ApiResult> {
  if (req.bodyTooLarge) return apiError(413, "The body is too large.");
  let body: unknown;
  try {
    body = JSON.parse(req.body ?? "");
  } catch {
    return apiError(400, "The body must be JSON.");
  }
  return path === PENDING_RUN_PATH ? pendingRun(d, body) : registryWrite(registryOf(d), d, path, body, new Withholder(d.scanner));
}

/**
 * The pending-run poll, after server.ts's Host check: 401 for a missing or unknown pairing token, 403 for a source
 * turned off; else the oldest pending run, claimed for the token's source, or null.
 */
async function pendingRun(d: ServerDeps, body: unknown): Promise<ApiResult> {
  const token = typeof body === "object" && body !== null ? (body as { token?: unknown }).token : undefined;
  if (typeof token !== "string" || token === "") return apiError(401, "A pairing token is required.");
  const paired = await d.store.findActivitySourceByTokenHash(tokenHash(token));
  if (paired === null) return apiError(401, "The pairing token is not known.");
  if (!paired.enabled) return apiError(403, `The activity source ${paired.source} is turned off.`);
  return { status: 200, value: { run: await d.store.claimPendingRun(paired.source) } };
}
