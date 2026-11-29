// What the capabilities of the hand-wired paths share (design 09-api-registry, phase 4 of 4 of
// local-task-tk_ct_0c06bd34): a run that calls the handler the hand-wired route calls, and answers its value as the
// capability's. The hand-wired routes come before the registry's, so over HTTP a request still gets the handler's own
// status and text; the run is reached for the paths the routes pass on (api.ts's reads, a POST whose dependency this
// server does not wire) and by the chat's call_feature. The handlers are imported inside each run, so
// scripts/gen-api.mjs never loads them; this file imports only types and the registry.

import type { ApiResult } from "../ui/api.js";
import type { ServerDeps } from "../ui/server.js";
import { type CapabilityCtx, type Refusal, refuse } from "./registry.js";

/** The one output type of these capabilities: the handler's JSON object, its strings withheld at any depth. */
export type Answer = { [key: string]: unknown };

/** A handler's answer as the capability's: its value on a 2xx (the write routes' 202 too), else the refusal with its status and text. */
export async function answered(r: ApiResult | Promise<ApiResult>): Promise<Answer | Refusal> {
  const { status, value } = await r;
  if (status >= 200 && status < 300) return value as Answer;
  const error = (value as { error?: unknown } | null)?.error;
  return refuse(status, typeof error === "string" ? error : "Refused.");
}

/** api.ts's answer for a GET path: the path's `:name` fields and the other string fields as the query, as the dashboard sends them. */
export async function viaApi(c: CapabilityCtx, path: string, input: Record<string, unknown>): Promise<Answer | Refusal> {
  const inPath = new Set(path.split("/").filter((s) => s.startsWith(":")).map((s) => s.slice(1)));
  const params = new URLSearchParams(Object.entries(input).filter((e): e is [string, string] => !inPath.has(e[0]) && typeof e[1] === "string"));
  const url = path.split("/").map((s) => (s.startsWith(":") ? String(input[s.slice(1)]) : s)).join("/");
  return answered((await import("../ui/api.js")).api(c.d, new URL(`http://localhost${url}?${params}`)));
}

/**
 * A hand-wired POST route's run: `call` when the server wires what the route needs (its `matches` in write-routes-*.ts),
 * else the 405 the route table gives a POST no route takes.
 */
export function wiredPost<I>(wired: (d: ServerDeps) => boolean, call: (d: ServerDeps, body: I) => ApiResult | Promise<ApiResult>) {
  return async (c: CapabilityCtx, input: I): Promise<Answer | Refusal> => {
    if (wired(c.d)) return answered(call(c.d, input));
    return refuse(405, (await import("../ui/write-routes.js")).POST_ONLY);
  };
}

/** A hand-wired GET whose route always answers: `call` with the server's dependencies and the input. */
export const wiredGet = <I>(call: (d: ServerDeps, input: I) => ApiResult | Promise<ApiResult>) => (c: CapabilityCtx, input: I): Promise<Answer | Refusal> => answered(call(c.d, input));

export const hasPauses = (d: ServerDeps): boolean => d.pauses !== undefined;
export const hasCommands = (d: ServerDeps): boolean => d.commands !== undefined;
export const hasCalendar = (d: ServerDeps): boolean => d.settings?.calendar !== undefined;
