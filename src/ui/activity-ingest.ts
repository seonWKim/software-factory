// The activity source paths' one difference from the other POSTs (design 08-activity): a source posting its events or
// steps is not the dashboard, so it has no page origin and no CSRF token. server.ts sends exactly these paths here
// after its Host check (127.0.0.1 or localhost only), and this skips the Origin and CSRF checks of write-routes.ts; the
// body size and JSON checks stay, and the declared capabilities activity.ingest, activity.steps and activity.pending-run
// (phase 1 of 2 of local-task-tk_a3f9780f: a source polls for the next confirmed run) check the pairing token in the body,
// and so do activity.pending-step, activity.pending-finish and activity.pending-screenshot, whose paths carry the run's id: each is matched by its
// full shape, one non-empty id segment between the pending-run path and /step, /finish or /screenshot, never as a prefix.

import { type ApiResult, apiError } from "./api.js";
import { registryOf } from "../api/index.js";
import { registryWrite } from "../api/registry.js";
import { Withholder } from "./withhold.js";
import type { ServerDeps, UiRequest } from "./server.js";

/** activity.ingest's path. */
export const INGEST_PATH = "/api/v1/activity/ingest";
/** activity.steps' path. */
export const STEPS_PATH = "/api/v1/activity/steps";
/** activity.pending-run's path: where a paired source polls for the next confirmed automation run. */
export const PENDING_RUN_PATH = "/api/v1/automation/pending";
/** The POST paths a source posts to, taken without the Origin and CSRF checks; matched exactly, never as a prefix. */
const SOURCE_PATHS: readonly string[] = [INGEST_PATH, STEPS_PATH, PENDING_RUN_PATH];

/** The paths of activity.pending-step, activity.pending-finish and activity.pending-screenshot, the run's id in one segment: matched whole. */
const PENDING_RUN_ID_PATH = /^\/api\/v1\/automation\/pending\/[^/]+\/(?:step|finish|screenshot)$/;

/** Whether `path` is one of the source paths, exactly, or one of the two run paths by their full shape. */
export const isSourcePath = (path: string): boolean => SOURCE_PATHS.includes(path) || PENDING_RUN_ID_PATH.test(path);

/** A source post's answer: 413 for a body over the limit, 400 for one that is not JSON, else its capability's. */
export async function ingest(d: ServerDeps, req: UiRequest, path: string): Promise<ApiResult> {
  if (req.bodyTooLarge) return apiError(413, "The body is too large.");
  let body: unknown;
  try {
    body = JSON.parse(req.body ?? "");
  } catch {
    return apiError(400, "The body must be JSON.");
  }
  return registryWrite(registryOf(d), d, path, body, new Withholder(d.scanner));
}
