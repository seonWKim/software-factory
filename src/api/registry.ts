// The API registry (design 09-api-registry): each capability is declared once, with its id, area, description,
// permission, method, path and input and output schemas, and its run. From that one declaration come its HTTP route
// (registryRead and registryWrite, wired by one READ_ROUTES and one WRITE_ROUTES entry), the OpenAPI document
// (openApi), the typed client (clientText) and the feature map (feature-map.ts). A write route is reached only behind
// write-routes.ts's guards (Origin, Content-Type, CSRF token, body size); every string a route answers goes through
// the Withholder by its output schema. The permission is declared only: no guard reads it yet.
// scripts/gen-api.mjs loads the declarations (src/api/index.ts) through its resolve hook with Node's type stripping: this
// file imports outside src/api/ only as types or inside callWrite (a dynamic import), and a declaration file imports code outside src/api/ inside its run
// (a dynamic import), so the script never loads a handler.

import type { UserId } from "../shared/types.js";
import type { ApiResult } from "../ui/api.js";
import type { ServerDeps } from "../ui/server.js";
import type { Withholder } from "../ui/withhold.js";
import { FEATURE_MAP_PREFIX, isFeatureMapPath, readFeatureMap } from "./feature-map.js";
import { withFullItemId } from "./item-id.js";
import { type ObjectSchema, type Schema, fromQuery, object } from "./schema.js";

/**
 * Who may call a capability: anyone who can read the dashboard, the owner, or a paired activity source (its pairing
 * token in the body, design 08-activity). Declared, not yet enforced.
 */
export type Permission = "read" | "owner" | "source";
export type Method = "GET" | "POST";

/** What a capability's run gets: the server's dependencies and the request's time. */
export interface CapabilityCtx {
  d: ServerDeps;
  now: Date;
}

const REFUSED: unique symbol = Symbol("refused");
/** A run's refusal: answered as `{ error }` with its status, never checked against the output schema. */
export interface Refusal {
  [REFUSED]: true;
  status: number;
  error: string;
}
export const refuse = (status: number, error: string): Refusal => ({ [REFUSED]: true, status, error });
const isRefusal = (v: unknown): v is Refusal => typeof v === "object" && v !== null && REFUSED in v;

/**
 * Where a streamed run writes its text (design 04-chat-agent). `write` takes each piece as it is written; `end`
 * flushes the held-back tail and answers true when a scan finding ended the stream (the run then answers its refusal
 * in the done event). The registry scans the text, never the run.
 */
export interface TextStream {
  write(piece: string): void;
  /** One step of the run (a tool call): sent as a `step` event after its label and error text are scanned like the text; a finding drops the step. */
  step(step: StreamStep): Promise<void>;
  end(): Promise<boolean>;
}

const STREAMED: unique symbol = Symbol("streamed");
/**
 * A run that streams: the registry starts it at once, sends its text as `text` events and its answer as the `done`
 * event. `signal` is the request's: it aborts when the reader stops before the done event (the server's response
 * closed unfinished), so the run can stop its work and still answer.
 */
export interface Streamed<O> {
  [STREAMED]: true;
  run(text: TextStream, signal: AbortSignal): Promise<O | Refusal>;
}
export const streamed = <O>(run: (text: TextStream, signal: AbortSignal) => Promise<O | Refusal>): Streamed<O> => ({ [STREAMED]: true, run });
const isStreamed = (v: unknown): v is Streamed<unknown> => typeof v === "object" && v !== null && STREAMED in v;

/**
 * The characters of streamed text held back until more text follows or the run ends, so a secret cut across two
 * pieces is scanned whole before any of it is sent: longer than the part of a token the scanner's patterns need to
 * match (a GitHub token is 40). A stored secret (the known_secret rule, any length) is covered by `sendable`.
 */
export const STREAM_HOLD = 64;

/**
 * How much of the text so far may be sent: all of it at the end; else nothing of its last STREAM_HOLD characters, nor
 * of its trailing run of non-space characters, however long. A stored secret of any length with no space in it is in
 * one such run, so none of it is sent before the whole value is there for the scan to match. Not covered: a stored
 * value longer than STREAM_HOLD with a space in it (the scanner does not name a stored value's length).
 */
export function sendable(text: string, end: boolean): number {
  if (end) return text.length;
  let word = text.length;
  while (word > 0 && !/\s/.test(text[word - 1]!)) word--;
  return Math.min(text.length - STREAM_HOLD, word);
}

/** One step of a streamed run: a plain label, its state, its time in milliseconds and, when it failed, the raw error. */
export interface StreamStep { id: string; label: string; state: "running" | "done" | "failed"; ms: number; error?: string }

/** One event of a streamed answer: a piece of text, a step, or the done event with the capability's answer (or its refusal's error). */
export type StreamEvent = { type: "text"; text: string } | ({ type: "step" } & StreamStep) | { type: "done"; answer: unknown } | { type: "done"; error: string };

export interface Capability<I, O> {
  /** `<area>.<name>`, lowercase words joined by `-`. */
  id: string;
  area: string;
  description: string;
  permission: Permission;
  method: Method;
  /**
   * Under /api/v1/, outside the feature map's own paths. A `:name` segment matches any one segment of the URL and is
   * read, still percent-encoded, into the input field of that name, replacing a query or body field of that name.
   */
  path: string;
  /** A GET reads it from the query parameters, a POST from the JSON body, and both from the path's `:name` segments. */
  input: ObjectSchema<I>;
  /** A POST's largest body in bytes, when it differs from the write routes' 64 KB (images, the item command's 16 KB); a larger one is a 413. */
  max_body?: number;
  /** The status of an answer that is not a refusal: 200, or 202 for a request the controller still handles. */
  status?: 200 | 202;
  output: Schema<O>;
  /** True when the handler already scans every text of its answer on its own channel (the transcript's `ui`): the registry does not scan it again. */
  scanned?: true;
  /**
   * True when a run may answer `streamed(...)` (a POST whose input asks for it, chat.send's `stream: true`): the
   * answer is then newline-delimited events, `text` pieces and one `done` event holding the output. The OpenAPI
   * document names that content too; the typed client gets a second call that reads it.
   */
  streams?: true;
  /**
   * For a POST: whether its write can be undone (design 08-permissions). The chat's call_write runs a reversible one
   * without asking in `ask_irreversible` and holds any other; undeclared counts as irreversible.
   */
  reversible?: boolean;
  /**
   * For a POST: the chat's call_write may run it in `full` without the owner's confirm (design 08-permissions).
   * Absent, call_write holds it in `full`; `ask_all` and `ask_irreversible` decide as before.
   */
  without_asking?: boolean;
  run(c: CapabilityCtx, input: I): O | Refusal | Streamed<O> | Promise<O | Refusal | Streamed<O>>;
}

/** A capability as the registry keeps it, its input type erased (the registry parses the input before run). */
export interface Declared extends Omit<Capability<unknown, unknown>, "run"> {
  run(c: CapabilityCtx, input: unknown): Promise<unknown>;
}

/** The one call a declaration file makes per capability. */
export function declare<I, O>(c: Capability<I, O>): Declared {
  return { ...c, run: async (ctx, input) => c.run(ctx, input as I) };
}

export interface Registry {
  readonly capabilities: readonly Declared[];
}

/** A server's registry: the declarations of src/api/index.ts, or a test's own (`api_registry`). */
export interface RegistryDeps {
  api_registry?: Registry;
}

const ID = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** The names of a declared path's `:name` segments, in order. */
const pathFields = (path: string): string[] => path.split("/").filter((s) => s.startsWith(":")).map((s) => s.slice(1));

/** The registry of these declarations; throws on a malformed id or path, or on two that clash. */
export function buildRegistry(capabilities: readonly Declared[]): Registry {
  const ids = new Set<string>(), routes = new Set<string>();
  for (const c of capabilities) {
    if (!ID.test(c.id) || !c.id.startsWith(`${c.area}.`)) throw new Error(`capability ${c.id}: the id must be <area>.<name> in lowercase words`);
    if (!c.path.startsWith("/api/v1/") || isFeatureMapPath(c.path)) throw new Error(`capability ${c.id}: the path must be under /api/v1/, outside ${FEATURE_MAP_PREFIX}`);
    const unread = pathFields(c.path).find((f) => !Object.hasOwn(c.input.fields, f) || c.input.fields[f]!.optional);
    if (unread !== undefined) throw new Error(`capability ${c.id}: the path's :${unread} must be a required input field`);
    const route = `${c.method} ${c.path}`;
    if (ids.has(c.id) || routes.has(route)) throw new Error(`capability ${c.id}: its id or ${route} is declared twice`);
    ids.add(c.id);
    routes.add(route);
  }
  return { capabilities: [...capabilities].sort((a, b) => a.id.localeCompare(b.id)) };
}

/** A declared path's `:name` segments read from a URL path (raw, still percent-encoded), or null when it does not match. */
function pathParams(declared: string, path: string): Record<string, string> | null {
  const want = declared.split("/"), got = path.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (const [i, w] of want.entries()) {
    const g = got[i]!;
    if (w.startsWith(":") && g !== "") params[w.slice(1)] = g;
    else if (w !== g) return null;
  }
  return params;
}

interface Match {
  c: Declared;
  params: Record<string, string>;
}

/** The capability of this method at this URL path: a path with no `:name` segment first, then the first pattern that matches. */
function capabilityAt(r: Registry, method: Method, path: string): Match | undefined {
  const exact = r.capabilities.find((c) => c.method === method && c.path === path);
  if (exact) return { c: exact, params: {} };
  for (const c of r.capabilities) {
    const params = c.method === method && c.path.includes("/:") ? pathParams(c.path, path) : null;
    if (params) return { c, params };
  }
  return undefined;
}

/** True when the registry answers this GET path: the feature map or a GET capability. */
export function registryReads(r: Registry, path: string): boolean {
  return isFeatureMapPath(path) || capabilityAt(r, "GET", path) !== undefined;
}

/** True when a POST capability is declared at this path. */
export const registryWrites = (r: Registry, path: string): boolean => capabilityAt(r, "POST", path) !== undefined;

/** The declared largest body of the POST capability at this path, or undefined (the write routes' own limit). */
export const registryMaxBody = (r: Registry, path: string): number | undefined => capabilityAt(r, "POST", path)?.c.max_body;

/** The raw input with the path's values over it: a path value replaces a query or body field of the same name. */
function withParams(raw: unknown, params: Record<string, string>): unknown {
  if (Object.keys(params).length === 0) return raw;
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? { ...raw, ...params } : raw;
}

/** Parses the input, makes a read's short item ID full (item-id.ts), runs the capability and renders its answer through the Withholder by its output schema. */
async function serve(m: Match, d: ServerDeps, raw: unknown, w: Pick<Withholder, "plain">): Promise<ApiResult> {
  const { c } = m;
  const input = c.input.parse(withParams(raw, m.params));
  if (!input.ok) return { status: 400, value: { error: input.error } };
  const named = await withFullItemId(c, d, input.value);
  if ("ambiguous" in named) return { status: 400, value: { error: named.ambiguous } };
  const result = await c.run({ d, now: d.clock.now() }, named.input);
  const text = c.scanned ? async (v: string) => v : async (v: string) => (await w.plain(v)).text;
  if (isStreamed(result)) return { status: c.status ?? 200, value: null, stream: eventsOf(c, result, w, text) };
  if (isRefusal(result)) return { status: result.status, value: { error: await text(result.error) } };
  const out = await c.output.render(result, text);
  return out.ok ? { status: c.status ?? 200, value: out.value } : { status: 500, value: { error: `The capability's answer does not match its schema: ${out.error}` } };
}

/**
 * A queue of events read as an async iterable: pushed as they come, read in order, buffered until read. The reader's
 * `return` (it stops reading) calls `stopped` at once, even while a read waits, and ends the reads; later pushes are dropped.
 */
function eventQueue<T>(stopped: () => void): { push(e: T): void; end(): void; events: AsyncIterable<T> } {
  const items: T[] = [];
  let ended = false;
  let closed = false;
  let wake: (() => void) | null = null;
  const poke = () => {
    wake?.();
    wake = null;
  };
  const done = (): IteratorResult<T> => ({ done: true, value: undefined });
  return {
    push: (e) => {
      if (closed) return;
      items.push(e);
      poke();
    },
    end: () => {
      ended = true;
      poke();
    },
    events: {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          for (;;) {
            if (closed) return done();
            if (items.length > 0) return { done: false, value: items.shift()! };
            if (ended) return done();
            await new Promise<void>((r) => (wake = r));
          }
        },
        return: async () => {
          if (!closed && !ended) stopped();
          closed = true;
          items.length = 0;
          poke();
          return done();
        },
      }),
    },
  };
}

/**
 * The text a streamed run writes, scanned before any of it is sent (channel ui, through the Withholder): each piece
 * scans all the text so far, and only its `sendable` part is sent; `end`
 * scans it once more and sends the tail. A finding sends nothing more.
 */
function textStream(w: Pick<Withholder, "plain">, push: (e: StreamEvent) => void): TextStream {
  let full = "";
  let sent = 0;
  let found = false;
  let scanned = -1;
  let chain = Promise.resolve();
  const flush = (end: boolean) => async () => {
    // The text as it is now: a piece written during the scan waits for the next one. Pieces queued behind one scan
    // are all in its text, so the same text is not scanned again.
    const now = full;
    if (found || (now.length === scanned && !end)) return;
    if (now.length !== scanned) {
      scanned = now.length;
      if ((await w.plain(now, { channel: "ui" })).withheld) {
        found = true;
        return;
      }
    }
    const upto = sendable(now, end);
    if (upto > sent) {
      push({ type: "text", text: now.slice(sent, upto) });
      sent = upto;
    }
  };
  return {
    // On the text's chain, so a step and the text around it keep their order.
    step: (step) => {
      chain = chain.then(async () => {
        if (found) return;
        if (!(await w.plain(`${step.label}\n${step.error ?? ""}`, { channel: "ui" })).withheld) push({ type: "step", ...step });
      });
      return chain;
    },
    write: (piece) => {
      if (piece === "" || found) return;
      full += piece;
      chain = chain.then(flush(false));
    },
    end: async () => {
      chain = chain.then(flush(true));
      await chain;
      return found;
    },
  };
}

/**
 * A streamed run's events: started at once, with the request's signal. A reader that stops before the done event (its
 * iterator's return: the server's response closed unfinished) aborts that signal; the run still goes to its end, which
 * the signal may make sooner, and nobody reads its answer. Its text, then one done event: the answer checked and
 * withheld by the output schema as a JSON answer is, or a refusal's or a thrown error's text.
 */
function eventsOf(c: Declared, s: Streamed<unknown>, w: Pick<Withholder, "plain">, text: (v: string) => Promise<string>): AsyncIterable<StreamEvent> {
  const request = new AbortController();
  const q = eventQueue<StreamEvent>(() => request.abort());
  const t = textStream(w, q.push);
  void (async () => {
    let done: StreamEvent;
    try {
      const result = await s.run(t, request.signal);
      await t.end();
      if (isRefusal(result)) done = { type: "done", error: await text(result.error) };
      else {
        const out = await c.output.render(result, text);
        done = out.ok ? { type: "done", answer: out.value } : { type: "done", error: `The capability's answer does not match its schema: ${out.error}` };
      }
    } catch {
      done = { type: "done", error: "The capability failed." };
    }
    q.push(done);
    q.end();
  })();
  return q.events;
}

/** A GET the registry answers (registryReads): the feature map or a capability with its query as input. */
export async function registryRead(r: Registry, d: ServerDeps, url: URL, w: Pick<Withholder, "plain">): Promise<ApiResult> {
  const map = readFeatureMap(r, url.pathname);
  if (map !== null) return map;
  const m = capabilityAt(r, "GET", url.pathname);
  return m ? serve(m, d, fromQuery(m.c.input, url.searchParams), w) : { status: 404, value: { error: "Not found." } };
}

/** A POST capability's answer, after write-routes.ts's guards parsed the body. */
export async function registryWrite(r: Registry, d: ServerDeps, path: string, body: unknown, w: Pick<Withholder, "plain">): Promise<ApiResult> {
  const m = capabilityAt(r, "POST", path);
  return m ? serve(m, d, body, w) : { status: 404, value: { error: "Not found." } };
}

/**
 * A GET capability called in-process by its id, with its input as JSON (the chat's call_feature, design
 * 04-chat-agent): the same serve as the HTTP route, so its input check, withholding and output check. An unknown id
 * answers 404 and a POST capability 405; neither runs.
 */
export async function callCapability(r: Registry, d: ServerDeps, id: string, input: unknown, w: Pick<Withholder, "plain">): Promise<ApiResult> {
  const m = byId(r, id, "GET");
  return "c" in m ? serve(m, d, input, w) : m.answer;
}

/** The capability of this method with this id, or the answer that it has none: 404 for an unknown id, 405 for the other method. */
function byId(r: Registry, id: string, method: Method): Match | { answer: ApiResult } {
  const c = r.capabilities.find((x) => x.id === id);
  if (!c) return { answer: { status: 404, value: { error: `No feature ${id}.` } } };
  return c.method === method ? { c, params: {} } : { answer: { status: 405, value: { error: `${id} is a ${c.method} feature; only ${method} features are called here.` } } };
}

/** What a POST capability called in process is given: the store, the egress scanner, the clock, and the caller's owner decision, if any. */
export type WriteCallDeps = Pick<ServerDeps, "store" | "scanner" | "clock"> & { pauses?: Pick<NonNullable<ServerDeps["pauses"]>, "authorize"> };

/**
 * A POST capability called in process by its id as `actor` (a held write's `confirm <id>`, design 08-permissions):
 * the same serve as its HTTP route (input check, run, withholding, output check), with `actor` as the page's factory
 * user (`commands.actor` and `pauses.principal`), so tasks.create and plugins.import store as that user. The caller
 * makes the owner check first: the registry does not read the permission yet. An unknown id answers 404 and a GET
 * capability 405; neither runs.
 */
export async function callWrite(r: Registry, d: WriteCallDeps, id: string, input: unknown, actor: UserId): Promise<ApiResult> {
  const m = byId(r, id, "POST");
  if (!("c" in m)) return m.answer;
  const { Withholder } = await import("../ui/withhold.js");
  // The in-process caller has no page: the capabilities called here read only these, and the acting user. The owner
  // check a capability makes (ownerOf) reads the caller's own decision (`d.pauses.authorize`); with none it refuses.
  const authorize = d.pauses?.authorize ?? (async () => ({ allow: false, reason: "no owner check in process" }));
  const deps = { ...d, commands: { actor, source: "config", token: "" }, pauses: { principal: async () => actor, authorize } } as unknown as ServerDeps;
  return serve(m, deps, input, new Withholder(d.scanner));
}

/**
 * The API's version, the OpenAPI document's info.version. Bump it with any breaking change (a removed path or method,
 * a removed property, a changed type, a property that becomes required, a new required input field); an added optional
 * field is not one. tests/api-openapi.test.ts fails on a breaking change without a greater version.
 */
export const API_VERSION = "1";

const ERROR_BODY = { type: "object", properties: { error: { type: "string" } }, required: ["error"] };

/** A declared path as OpenAPI writes it: each `:name` segment as `{name}`. */
const openApiPath = (path: string): string => path.split("/").map((s) => (s.startsWith(":") ? `{${s.slice(1)}}` : s)).join("/");

/** One line of a streamed answer (StreamEvent): a text piece, or the done event with the output or an error. */
const streamEventSchema = (output: Record<string, unknown>): Record<string, unknown> => ({
  oneOf: [
    { type: "object", properties: { type: { const: "text" }, text: { type: "string" } }, required: ["type", "text"] },
    {
      type: "object", required: ["type", "id", "label", "state", "ms"],
      properties: {
        type: { const: "step" }, id: { type: "string" }, label: { type: "string" }, state: { enum: ["running", "done", "failed"] }, ms: { type: "integer" }, error: { type: "string" },
      },
    },
    { type: "object", properties: { type: { const: "done" }, answer: output }, required: ["type", "answer"] },
    { type: "object", properties: { type: { const: "done" }, error: { type: "string" } }, required: ["type", "error"] },
  ],
});

/** The OpenAPI 3.1 document of the registry's capabilities. */
export function openApi(r: Registry): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const c of r.capabilities) {
    const inPath = pathFields(c.path), fields = Object.entries(c.input.fields).filter(([name]) => !inPath.includes(name));
    const parameters = inPath.map((name) => ({ name, in: "path", required: true, schema: c.input.fields[name]!.json() }));
    const io = c.method === "GET"
      ? { parameters: [...parameters, ...fields.map(([name, s]) => ({ name, in: "query", required: !s.optional, schema: s.json() }))] }
      : { ...(parameters.length > 0 && { parameters }), requestBody: { required: true, content: { "application/json": { schema: object(Object.fromEntries(fields)).json() } } } };
    (paths[openApiPath(c.path)] ??= {})[c.method.toLowerCase()] = {
      operationId: c.id,
      summary: c.description,
      tags: [c.area],
      "x-permission": c.permission,
      ...io,
      responses: {
        [String(c.status ?? 200)]: {
          description: c.status === 202 ? "Accepted" : "OK",
          content: { "application/json": { schema: c.output.json() }, ...(c.streams && { "application/x-ndjson": { schema: streamEventSchema(c.output.json()) } }) },
        },
        default: { description: "Refused", content: { "application/json": { schema: ERROR_BODY } } },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "software-factory API", version: API_VERSION, description: "Generated by scripts/gen-api.mjs from the declarations in src/api/index.ts. Do not edit: run `npm run gen:api`." },
    paths,
  };
}

/** docs/api/openapi.json's text. */
export const openApiText = (r: Registry): string => `${JSON.stringify(openApi(r), null, 2)}\n`;

const words = (id: string): string[] => id.split(/[.-]/);
const pascal = (id: string): string => words(id).map((w) => w[0]!.toUpperCase() + w.slice(1)).join("");
const camel = (id: string): string => { const p = pascal(id); return p[0]!.toLowerCase() + p.slice(1); };

/**
 * The generated client's streamed POST, written into it when a capability streams (client.ts has none): the input
 * with stream: true; each text event to onText and each step event to onStep as it arrives, then the done event's answer as value. An answer that
 * is not a stream (a refusal before it starts, plain JSON) is returned as postJson returns it, without its
 * stale-token retry; a stream that ends without an answer is not ok, with the done event's error.
 */
const POST_STREAM = [
  "/** A streamed POST's answer: as postJson's, the done event's answer as value. */",
  "type Answer<T> = { ok: boolean; status: number; value: T & { error?: string } };",
  "/** One step of a streamed run (a tool call): a plain label, its state, its time in milliseconds and, when it failed, the raw error. */",
  "export type Step = { id: string; label: string; state: \"running\" | \"done\" | \"failed\"; ms: number; error?: string };",
  "/** A streamed POST (input with stream: true): each text event to onText and each step event to onStep as it arrives, then the done event's answer; a plain JSON answer (a refusal) as postJson gives it. */",
  "async function postStream<T>(url: string, token: string, input: object, onText: (text: string) => void, onStep: (step: Step) => void, signal?: AbortSignal): Promise<Answer<T>> {",
  "  const res = await fetch(url, {",
  "    method: \"POST\",",
  "    headers: { accept: \"application/x-ndjson\", \"content-type\": \"application/json\", \"x-csrf-token\": token },",
  "    body: JSON.stringify({ ...input, stream: true }),",
  "    signal: signal ?? null,",
  "  });",
  "  if (!(res.headers.get(\"content-type\") ?? \"\").startsWith(\"application/x-ndjson\") || res.body === null) {",
  "    let value = {} as T & { error?: string };",
  "    try {",
  "      value = (await res.json()) as T & { error?: string };",
  "    } catch {",
  "      // An error without a JSON body: the caller says the status.",
  "    }",
  "    return { ok: res.ok, status: res.status, value };",
  "  }",
  "  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();",
  "  let rest = \"\";",
  "  let done: { answer?: T; error?: string } | null = null;",
  "  for (;;) {",
  "    const chunk = await reader.read();",
  "    if (chunk.done) break;",
  "    const lines = (rest + chunk.value).split(\"\\n\");",
  "    rest = lines.pop() ?? \"\";",
  "    for (const line of lines) {",
  "      if (line.trim() === \"\") continue;",
  "      const e = JSON.parse(line) as { type?: string; text?: unknown; answer?: T; error?: string } & Partial<Step>;",
  "      if (e.type === \"text\" && typeof e.text === \"string\") onText(e.text);",
  "      else if (e.type === \"step\") onStep(e as Step);",
  "      else if (e.type === \"done\") done = e;",
  "    }",
  "  }",
  "  if (done?.answer !== undefined) return { ok: true, status: res.status, value: done.answer as T & { error?: string } };",
  "  return { ok: false, status: res.status, value: { error: done?.error ?? \"The stream ended without an answer.\" } as unknown as T & { error?: string } };",
  "}",
];

/** web/src/api/generated.ts's text: per capability its input and output types and one call through client.ts. */
export function clientText(r: Registry): string {
  const head = [
    "// GENERATED by scripts/gen-api.mjs from the capability declarations in src/api/index.ts (design 09-api-registry).",
    "// Do not edit this file: change a declaration and run `npm run gen:api`.",
  ];
  if (r.capabilities.length === 0) return [...head, "", "export {};", ""].join("\n");
  const gets = r.capabilities.some((c) => c.method === "GET"), posts = r.capabilities.some((c) => c.method === "POST");
  const lines = [...head, "", `import { ${[gets && "getJson", posts && "postJson"].filter(Boolean).join(", ")} } from "./client.js";`, ""];
  if (gets) {
    lines.push(
      "/** A GET's query string from its input: fields left out or null are not sent. */",
      "function query(input: Record<string, unknown>): string {",
      "  const p = new URLSearchParams();",
      "  for (const [k, v] of Object.entries(input)) if (v !== undefined && v !== null) p.set(k, String(v));",
      "  const s = p.toString();",
      "  return s === \"\" ? \"\" : `?${s}`;",
      "}",
      "",
    );
  }
  if (r.capabilities.some((c) => c.streams)) lines.push(...POST_STREAM, "");
  for (const c of r.capabilities) {
    const [In, Out] = [`${pascal(c.id)}Input`, `${pascal(c.id)}Output`];
    lines.push(`export type ${In} = ${c.input.ts()};`, `export type ${Out} = ${c.output.ts()};`, `/** ${c.description} (${c.method} ${c.path}, permission ${c.permission}) */`);
    const inPath = pathFields(c.path);
    if (inPath.length === 0) {
      lines.push(c.method === "GET"
        ? `export const ${camel(c.id)} = (input: ${In}): Promise<${Out}> => getJson<${Out}>(${JSON.stringify(c.path)} + query(input));`
        : `export const ${camel(c.id)} = (token: string, input: ${In}, signal?: AbortSignal) => postJson<${Out} & { error?: string }>(${JSON.stringify(c.path)}, token, input, signal);`);
    } else {
      // The path's fields go into the URL, each through encodeURIComponent; the other fields are the query or the body.
      const url = `\`${c.path.split("/").map((s) => (s.startsWith(":") ? `\${encodeURIComponent(input.${s.slice(1)})}` : s)).join("/")}\``;
      const rest = `const { ${inPath.map((f) => `${f}: _${f}`).join(", ")}, ...rest } = input;`;
      lines.push(c.method === "GET"
        ? `export const ${camel(c.id)} = (input: ${In}): Promise<${Out}> => { ${rest} return getJson<${Out}>(${url} + query(rest)); };`
        : `export const ${camel(c.id)} = (token: string, input: ${In}, signal?: AbortSignal) => { ${rest} return postJson<${Out} & { error?: string }>(${url}, token, rest, signal); };`);
    }
    if (c.streams && c.method === "POST") {
      const url = inPath.length === 0 ? JSON.stringify(c.path) : `\`${c.path.split("/").map((s) => (s.startsWith(":") ? `\${encodeURIComponent(input.${s.slice(1)})}` : s)).join("/")}\``;
      const body = inPath.length === 0 ? "input" : `(({ ${inPath.map((f) => `${f}: _${f}`).join(", ")}, ...rest }) => rest)(input)`;
      lines.push(
        `/** ${c.id} streamed: each text piece to onText and each step to onStep as it happens, then the done event's answer as value. */`,
        `export const ${camel(c.id)}Stream = (token: string, input: Omit<${In}, "stream">, onText: (text: string) => void, onStep: (step: Step) => void, signal?: AbortSignal) => postStream<${Out}>(${url}, token, ${body}, onText, onStep, signal);`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** Where the declaration files sit, beside the index that lists them. */
export const DECLARATION_DIR = "capabilities";

/** The declaration files (base names, no `.ts`) the index does not import, and the imports with no file. */
export function indexGaps(indexText: string, files: readonly string[]): { unlisted: string[]; missing: string[] } {
  const listed = new Set([...indexText.matchAll(new RegExp(`from "\\./${DECLARATION_DIR}/([a-z0-9-]+)\\.js"`, "g"))].map((m) => m[1]!));
  const present = new Set(files.filter((f) => f.endsWith(".ts")).map((f) => f.slice(0, -".ts".length)));
  return { unlisted: [...present].filter((f) => !listed.has(f)).sort(), missing: [...listed].filter((f) => !present.has(f)).sort() };
}
