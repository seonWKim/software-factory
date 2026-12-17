// The Activity capability (design 09-dashboard-activity, 09-api-registry): what the Activity page and the chat read.
// The query stays in src/ui/activity-api.ts; the handler is imported inside the run, so scripts/gen-api.mjs, which loads
// this file with Node's type stripping, never loads it. The owner's day (design 08-activity): day.recent and day.clear
// read and clear the stored activity events; day.sources, day.pair and day.set-source list, pair and switch the
// paired sources; day.select-source turns one source on through the integrations setting; activity.ingest is where a
// source posts its events, authorized by its pairing token in the body (src/ui/activity-ingest.ts sends its path here
// without the Origin and CSRF checks). Every handler takes the on source per request from the one resolver
// (src/activity/selected-source.ts: the integrations entry, else plugins.activity_source), so a switch needs no
// restart; the intake, day.pair and day.set-source answer 404 while no source is on. activity.steps is where a paired source posts
// page steps (design 08-activity): only the step fields are taken, and a step is stored only on a host the owner opted
// in (activity.steps_hosts, settings.steps-hosts), or on any host when activity.steps_scope is all, and never on the
// skip list or off a non-empty allow list; typed text is never one of its fields.
// activity.pending-run (phase 1 of 2 of local-task-tk_a3f9780f) is where a paired source polls for the next confirmed
// automation run: permission source, the same pairing-token check as activity.steps, after server.ts's localhost Host
// check; it claims the oldest pending run for the token's source, only one queued within the last 30 seconds (an older
// pending run finishes failed). activity.pending-step and activity.pending-finish (design 08-schedules-actions) are where
// the claiming source reports one step's outcome and finishes the run once, with the same token check; the run must be
// the token's source's claimed run. Nothing enqueues a run until phase 2.

import type { Timestamp } from "../../shared/types.js";
import type { PendingRun } from "../../interfaces/factory-store.js";
import { type CapabilityCtx, type Declared, type Refusal, declare, refuse } from "../registry.js";
import { array, boolean, integer, nullable, number, object, oneOf, optional, string } from "../schema.js";

const LINK = nullable(object({ kind: oneOf(["transcript", "log"] as const), href: nullable(string()), text: string() }));
const ACTION = object({ seq: number(), kind: string(), subject: string(), outcome: string(), reason: string(), at: string(), link: LINK });
/** day.recent's default and largest `limit`. */
const RECENT_LIMIT = 100;
const RECENT_MAX = 1000;
/** An event's kinds (design 08-activity): a page visited, a tab focused, a tab closed. */
const KINDS = ["visit", "focus", "close"] as const;
const EVENT = object({
  seq: number(), source: string(), host: string(), url: string(), title: string(), at: string(), recorded_at: string(),
  kind: optional(oneOf(KINDS)), duration_ms: optional(integer()),
});
const SOURCE = object({ source: string(), enabled: boolean(), paired_at: string(), last_event_at: nullable(string()) });
const POSTED = object({ host: string(), at: string(), url: optional(string()), title: optional(string()), kind: optional(oneOf(KINDS)), duration_ms: optional(integer()) });
const NO_SOURCE = "No activity source is configured: select one (day.select-source) or set plugins.activity_source.";
/** A step's actions (design 08-activity): a control clicked, filled in, submitted or picked from. */
const ACTIONS = ["click", "input", "submit", "select"] as const;
/** The longest control name stored; a longer one is cut to it. */
const NAME_MAX = 80;
const STEP = object({ url: string(), at: string(), action: oneOf(ACTIONS), role: string(), name: string(), order: integer() });
/** The largest screenshot body, in bytes; a larger one is a 413. */
const SCREENSHOT_MAX = 1_048_576;
const JPEG_URL = "data:image/jpeg;base64,";
const PENDING_RUN = object({
  id: string(), held_id: string(), steps: array(object({ action: oneOf(ACTIONS), role: string(), name: string(), url: string() })),
  status: oneOf(["pending", "claimed", "done", "failed"] as const), reason: nullable(string()), created_at: string(),
  claimed_at: nullable(string()), claimed_by: nullable(string()), finished_at: nullable(string()),
  values: array(object({ step: integer(), value: string() })),
});

/** The claimed run `id` the token's source holds, or the refusal: the token's, 404 for an unknown run, 409 for one it does not hold. */
async function heldRun(c: CapabilityCtx, token: string | undefined, id: string): Promise<{ source: string; run: PendingRun } | Refusal> {
  const on = await onSource(c);
  if (typeof on !== "string") return on;
  const source = await pairedSource(c, token);
  if (typeof source !== "string") return source;
  const run = await c.d.store.getPendingRun(id);
  if (run === null) return refuse(404, `No automation run ${id}.`);
  if (run.status !== "claimed" || run.claimed_by !== source) return refuse(409, `The automation run ${id} is ${run.status === "claimed" ? "claimed by another source" : run.status}.`);
  return { source, run };
}

/** The on source's name (the integrations entry, else plugins.activity_source), read per request; null when none is on. */
async function selected(c: CapabilityCtx): Promise<string | null> {
  return (await import("../../activity/selected-source.js")).selectedActivitySource(c.d, c.d.activity?.source);
}

/** The on source's name, or the 404 while none is on. */
export const onSource = async (c: CapabilityCtx): Promise<string | Refusal> => (await selected(c)) ?? refuse(404, NO_SOURCE);

/** The registered ActivitySource plugin names: the ones the integrations entry may name (src/plugins.ts checkIntegrations). */
const availableSources = async (): Promise<string[]> => Object.keys((await import("../../plugins.js")).REGISTRY.activity_source.plugins);

/** The enabled source the pairing token names, or the refusal: 401 for a missing or unknown token, 403 for a source turned off. */
export async function pairedSource(c: CapabilityCtx, token: string | undefined): Promise<string | Refusal> {
  if (token === undefined || token === "") return refuse(401, "A pairing token is required.");
  const { tokenHash } = await import("../../identity/passport/token.js");
  const paired = await c.d.store.findActivitySourceByTokenHash(tokenHash(token));
  if (paired === null) return refuse(401, "The pairing token is not known.");
  return paired.enabled ? paired.source : refuse(403, `The activity source ${paired.source} is turned off.`);
}

/** The lower-case host of a page URL, or null when it is not one. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** The skip and allow lists the server was given, each left out its default. */
async function hostLists(c: CapabilityCtx): Promise<{ skip_hosts: string[]; allow_hosts: string[] }> {
  const { ACTIVITY_DEFAULTS } = await import("../../activity/config.js");
  const a = c.d.activity;
  return { skip_hosts: [...(a?.skip_hosts ?? ACTIVITY_DEFAULTS.skip_hosts)], allow_hosts: [...(a?.allow_hosts ?? ACTIVITY_DEFAULTS.allow_hosts)] };
}

/** The hosts the owner opted in for steps (activity.steps_hosts, empty by default) and where steps are stored (activity.steps_scope, listed by default). */
async function stepsSettings(c: CapabilityCtx): Promise<{ steps_hosts: string[]; steps_scope: "all" | "listed" }> {
  const { effectiveGlobal } = await import("../../ui/settings-api.js");
  const [hosts, scope] = await Promise.all([effectiveGlobal(c.d, "activity.steps_hosts"), effectiveGlobal(c.d, "activity.steps_scope")]);
  return { steps_hosts: [...hosts.value], steps_scope: scope.value };
}

const ACTOR = object({
  actor_id: string(), name: string(), about: string(), state: oneOf(["idle", "running", "attention"] as const), now: string(),
  last_at: nullable(string()), next_run_at: nullable(string()), transcript: LINK, actions: array(ACTION),
});

export const ACTIVITY: readonly Declared[] = [
  declare({
    id: "activity.actors", area: "activity",
    description: "Every autonomous actor with its name, what it does now, its last and next run and its recent actions (outcome, reason, transcript or log link; none older than the retention days), and the open factory alerts (clear one with POST /api/v1/alarms/dismiss).",
    permission: "read", method: "GET", path: "/api/v1/activity", input: object({}),
    output: object({ as_of: string(), retention_days: number(), actors: array(ACTOR), alerts: array(object({ alert_id: string(), text: string(), created_at: string() })) }),
    run: async (c) => (await import("../../ui/activity-api.js")).readActivity(c.d),
  }),
  declare({
    id: "day.recent", area: "day",
    description: "The owner's stored activity events (the host, page and title an activity source saw, and when, with its kind and duration_ms when the source sent them), newest first, at most limit (default 100, at most 1000). Events past activity.retention_days are gone.",
    permission: "read", method: "GET", path: "/api/v1/activity/events", input: object({ limit: optional(integer()) }),
    output: object({ events: array(EVENT) }),
    run: async (c, i) => ({ events: await c.d.store.listActivityEvents(Math.min(Math.max(i.limit ?? RECENT_LIMIT, 1), RECENT_MAX)) }),
  }),
  declare({
    id: "day.clear", area: "day",
    description: "Delete every stored activity event; answers how many it deleted. 403 for anyone but the owner.",
    permission: "owner", method: "POST", path: "/api/v1/activity/events/clear", input: object({}),
    output: object({ cleared: number() }),
    run: async (c) => ({ cleared: await c.d.store.clearActivityEvents() }),
  }),
  declare({
    id: "day.sources", area: "day",
    description: "The paired activity sources (name, whether enabled, when paired, when one last posted), the source that is on (selected: the integrations setting's activity_source, else plugins.activity_source; null when none), "
      + "the registered activity sources day.select-source may turn on (available), and the skip and allow host lists their events go through. An empty sources list while no source is on.",
    permission: "read", method: "GET", path: "/api/v1/activity/sources", input: object({}),
    output: object({ sources: array(SOURCE), selected: nullable(string()), available: array(string()), skip_hosts: array(string()), allow_hosts: array(string()) }),
    run: async (c) => {
      const on = await selected(c);
      return { sources: on === null ? [] : await c.d.store.listActivitySources(), selected: on, available: await availableSources(), ...(await hostLists(c)) };
    },
  }),
  declare({
    id: "day.pair", area: "day",
    description: "Pair the configured activity source: answers its new pairing token once (only its hash is kept) and enables it; pairing again replaces the old token. 404 while plugins.activity_source is left out.",
    permission: "owner", method: "POST", path: "/api/v1/activity/sources/pair", input: object({}),
    output: object({ source: string(), token: string() }),
    run: async (c) => {
      const source = await onSource(c);
      if (typeof source !== "string") return source;
      const { randomBytes } = await import("node:crypto");
      const { tokenHash } = await import("../../identity/passport/token.js");
      const token = randomBytes(32).toString("base64url");
      await c.d.store.pairActivitySource(source, tokenHash(token));
      return { source, token };
    },
  }),
  declare({
    id: "day.set-source", area: "day",
    description: "Turn a paired activity source on or off; a source turned off has its posts refused (403). 404 for a name that is not paired, or while plugins.activity_source is left out.",
    permission: "owner", method: "POST", path: "/api/v1/activity/sources/enabled", input: object({ source: string(), enabled: boolean() }),
    output: object({ source: string(), enabled: boolean() }),
    run: async (c, i) => {
      const source = await onSource(c);
      if (typeof source !== "string") return source;
      if (!(await c.d.store.setActivitySourceEnabled(i.source, i.enabled))) return refuse(404, `No activity source ${i.source} is paired.`);
      return { source: i.source, enabled: i.enabled };
    },
  }),
  declare({
    id: "day.select-source", area: "day",
    description: "Turn one activity source on: writes the integrations setting's activity_source entry through the settings write (with its audit record), so the intake, pairing and automation.run use it from the next request, with no restart. "
      + "source null removes the entry, so plugins.activity_source in factory.config.json (or none) is on again. Answers the source written and the one now on (selected). "
      + "400 for a name that is not an available activity source (day.sources' available), 403 for anyone but the owner.",
    permission: "owner", method: "POST", path: "/api/v1/activity/sources/select", input: object({ source: nullable(string()) }),
    output: object({ source: nullable(string()), selected: nullable(string()) }),
    run: async (c, i) => {
      const s = c.d.settings; // write-routes.ts serves the registry's writes only with pauses wired
      if (c.d.pauses === undefined || s === undefined) return refuse(404, "Not found.");
      const available = await availableSources();
      if (i.source !== null && !available.includes(i.source)) return refuse(400, `No activity source ${JSON.stringify(i.source)}; available: ${available.join(", ") || "none"}.`);
      const [{ effectiveGlobal, writeSettings }, { answerOf }] = await Promise.all([import("../../ui/settings-api.js"), import("../../ui/api.js")]);
      const { activity_source: _old, ...others } = (await effectiveGlobal(c.d, "integrations")).value;
      const entries = i.source === null ? others : { ...others, activity_source: i.source };
      const written = answerOf<{ ok: boolean }>(await writeSettings(c.d, s, { action: "set", key: "integrations", value: JSON.stringify(entries) }));
      if ("status" in written) return written;
      return { source: i.source, selected: await selected(c) };
    },
  }),
  declare({
    id: "activity.ingest", area: "activity",
    description: "Where a paired activity source posts what it saw: its pairing token and its events (host, at, and url, title, kind (visit, focus or close) and duration_ms (milliseconds, 0 or more) when it has them); any other field is 400. Each event on the skip list, or off a non-empty allow list, is dropped; the rest are stored once each. Answers how many it stored and skipped, the skip and allow host lists, the hosts opted in for steps (activity.steps_hosts) and where steps are stored (steps_scope: all or listed, activity.steps_scope), so a source can fetch them by posting no events. 401 for a missing or unknown token, 403 for a source turned off, 404 while plugins.activity_source is left out.",
    permission: "source", method: "POST", path: "/api/v1/activity/ingest", input: object({ token: optional(string()), events: array(POSTED) }),
    output: object({ stored: number(), skipped: number(), skip_hosts: array(string()), allow_hosts: array(string()), steps_hosts: array(string()), steps_scope: oneOf(["all", "listed"] as const) }),
    run: async (c, i) => {
      const on = await onSource(c);
      if (typeof on !== "string") return on;
      const negative = i.events.findIndex((e) => e.duration_ms !== undefined && e.duration_ms < 0);
      if (negative >= 0) return refuse(400, `events[${negative}].duration_ms must be 0 or more.`);
      const source = await pairedSource(c, i.token);
      if (typeof source !== "string") return source;
      const { activityPost } = await import("../../activity/record.js");
      const lists = await hostLists(c);
      const result = await activityPost(c.d.store, source, lists)(i.events);
      await c.d.store.markActivitySourceEvent(source);
      return { ...result, ...lists, ...(await stepsSettings(c)) };
    },
  }),
  declare({
    id: "activity.steps", area: "activity",
    description: "Where a paired activity source posts page steps: its pairing token and its steps, each only the page url, at, action (click, input, submit or select), the control's role and name, and its order on the page (0 or more); any other field, such as typed text, is 400, and a name over 80 characters is cut to 80. A step is stored once only when its host, or a domain it is under, is opted in (activity.steps_hosts, empty by default), or on any host when activity.steps_scope is all, and in either case not on the skip list or off a non-empty allow list; the rest, and a step with no page host or time, are dropped. Answers how many it stored and skipped. 401 for a missing or unknown token, 403 for a source turned off, 404 while plugins.activity_source is left out.",
    permission: "source", method: "POST", path: "/api/v1/activity/steps", input: object({ token: optional(string()), steps: array(STEP) }),
    output: object({ stored: number(), skipped: number() }),
    run: async (c, i) => {
      const on = await onSource(c);
      if (typeof on !== "string") return on;
      const negative = i.steps.findIndex((s) => s.order < 0);
      if (negative >= 0) return refuse(400, `steps[${negative}].order must be 0 or more.`);
      const source = await pairedSource(c, i.token);
      if (typeof source !== "string") return source;
      const { hostAllowed } = await import("../../activity/record.js");
      const { steps_hosts: optedIn, steps_scope: scope } = await stepsSettings(c);
      const lists = await hostLists(c);
      const keep = i.steps.flatMap((s) => {
        const host = hostOf(s.url), ms = Date.parse(s.at);
        if (host === null || Number.isNaN(ms) || (scope === "listed" && optedIn.length === 0)) return [];
        if ((scope === "listed" && !hostAllowed(host, { skip_hosts: [], allow_hosts: optedIn })) || !hostAllowed(host, lists)) return [];
        return [{ source, url: s.url, at: new Date(ms).toISOString() as Timestamp, action: s.action, role: s.role, name: [...s.name].slice(0, NAME_MAX).join(""), order: s.order }];
      });
      return { stored: await c.d.store.addFlowSteps(keep), skipped: i.steps.length - keep.length };
    },
  }),
  declare({
    id: "activity.pending-run", area: "activity",
    description: "Where a paired activity source polls for the next confirmed automation run: its pairing token claims the oldest pending run for its source, once, "
      + "and answers it with its steps (null when none is pending). 401 for a missing or unknown token, 403 for a source turned off, 404 while plugins.activity_source is left out.",
    permission: "source", method: "POST", path: "/api/v1/automation/pending", input: object({ token: optional(string()) }),
    output: object({ run: nullable(PENDING_RUN) }),
    run: async (c, i) => {
      const on = await onSource(c);
      if (typeof on !== "string") return on;
      const source = await pairedSource(c, i.token);
      if (typeof source !== "string") return source;
      return { run: await c.d.store.claimPendingRun(source) };
    },
  }),
  declare({
    id: "activity.pending-step", area: "activity",
    description: "Where the source that claimed an automation run reports one step's outcome: its pairing token, the step number (1-based, as the run's steps are numbered), "
      + "ok, and the page url when ok or the reason when not. The outcome is added to the run's step results and the run stays claimed. 400 for a step number outside the run's steps, "
      + "404 for an unknown run, 409 for a run this source did not claim or one already finished. 401 for a missing or unknown token, 403 for a source turned off, 404 while plugins.activity_source is left out.",
    permission: "source", method: "POST", path: "/api/v1/automation/pending/:id/step",
    input: object({ id: string(), token: optional(string()), step: integer(), ok: boolean(), url: optional(string()), reason: optional(string()) }),
    output: object({ recorded: boolean() }),
    run: async (c, i) => {
      const held = await heldRun(c, i.token, i.id);
      if ("status" in held) return held;
      if (i.step < 1 || i.step > held.run.steps.length) return refuse(400, `step must be from 1 to ${held.run.steps.length}.`);
      const step = { step: i.step, ok: i.ok, url: i.ok ? (i.url ?? null) : null, reason: i.ok ? null : (i.reason ?? null) };
      if (!(await c.d.store.recordPendingRunStep({ id: i.id, by: held.source, ...step }))) return refuse(409, `The automation run ${i.id} is no longer claimed.`);
      return { recorded: true };
    },
  }),
  declare({
    id: "activity.pending-screenshot", area: "activity",
    description: "Where the source that claimed an automation run posts its one final screenshot of the run's tab, once: its pairing token and the screenshot (a JPEG data URL, at most 1 MB). "
      + "404 for an unknown run, 409 for a run this source did not claim, one already finished, or one that already has a screenshot, 400 for a screenshot that is not a JPEG data URL, 413 for a body over 1 MB. "
      + "401 for a missing or unknown token, 403 for a source turned off, 404 while plugins.activity_source is left out.",
    permission: "source", method: "POST", path: "/api/v1/automation/pending/:id/screenshot", max_body: SCREENSHOT_MAX,
    input: object({ id: string(), token: optional(string()), screenshot: string() }),
    output: object({ recorded: boolean() }),
    run: async (c, i) => {
      const held = await heldRun(c, i.token, i.id);
      if ("status" in held) return held;
      if (!i.screenshot.startsWith(JPEG_URL)) return refuse(400, "The screenshot must be a JPEG data URL.");
      if (!(await c.d.store.recordPendingRunScreenshot(i.id, held.source, i.screenshot))) return refuse(409, `The automation run ${i.id} already has a screenshot or is no longer claimed.`);
      return { recorded: true };
    },
  }),
  declare({
    id: "activity.pending-finish", area: "activity",
    description: "Where the source that claimed an automation run finishes it, once: its pairing token, the status (done or failed) and the reason. The run's typed values are removed in the same update. "
      + "Answers the run's id, status and reason. 404 for an unknown run, 409 for a run this source did not claim or one already finished (a second finish). "
      + "401 for a missing or unknown token, 403 for a source turned off, 404 while plugins.activity_source is left out.",
    permission: "source", method: "POST", path: "/api/v1/automation/pending/:id/finish",
    input: object({ id: string(), token: optional(string()), status: oneOf(["done", "failed"] as const), reason: string() }),
    output: object({ id: string(), status: oneOf(["done", "failed"] as const), reason: string() }),
    run: async (c, i) => {
      const held = await heldRun(c, i.token, i.id);
      if ("status" in held) return held;
      if (!(await c.d.store.finishPendingRun({ id: i.id, status: i.status, reason: i.reason, by: held.source }))) return refuse(409, `The automation run ${i.id} is no longer claimed.`);
      return { id: i.id, status: i.status, reason: i.reason };
    },
  }),
];
