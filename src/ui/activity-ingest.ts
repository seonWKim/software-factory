// The activity intake's one difference from the other POSTs (design 08-activity): a source posting its events is not
// the dashboard, so it has no page origin and no CSRF token. server.ts sends this one path here after its Host check
// (127.0.0.1 or localhost only), and this skips the Origin and CSRF checks of write-routes.ts; the body size and JSON
// checks stay, and the declared capability activity.ingest checks the pairing token in the body.

import { type ApiResult, apiError } from "./api.js";
import { registryOf } from "../api/index.js";
import { registryWrite } from "../api/registry.js";
import { Withholder } from "./withhold.js";
import type { ServerDeps, UiRequest } from "./server.js";

/** activity.ingest's path, the one POST taken without the Origin and CSRF checks. */
export const INGEST_PATH = "/api/v1/activity/ingest";

/** The intake's answer: 413 for a body over the limit, 400 for one that is not JSON, else activity.ingest's. */
export async function ingest(d: ServerDeps, req: UiRequest): Promise<ApiResult> {
  if (req.bodyTooLarge) return apiError(413, "The body is too large.");
  let body: unknown;
  try {
    body = JSON.parse(req.body ?? "");
  } catch {
    return apiError(400, "The body must be JSON.");
  }
  return registryWrite(registryOf(d), d, INGEST_PATH, body, new Withholder(d.scanner));
}
