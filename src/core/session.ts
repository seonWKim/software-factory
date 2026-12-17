import { refusalReply } from "../shared/owner-refusal.js";
import { PrePushSelection } from "./pre-push-selection.js"; import { runChecks } from "../shared/run-checks.js"; import { failingTestFiles } from "../shared/checks.js"; import { type GateEntry, checkedLines, commandText, installStep } from "../shared/checks.js"; import { cachedInstall } from "../worker/install-cache.js";
import type { FactoryConfig } from "../shared/config-types.js";
import { requiredTier } from "../shared/diff-gate.js";
import type { Logger } from "../shared/log.js";
import { parseTriage } from "../shared/outputs.js";
import { IMPLEMENT_KINDS, INTERACTIVE, SESSION_ABANDONED, SESSION_RELEASED, branchFor, effectiveTier, floorTier } from "../shared/policy.js";
import { NumstatError, diffGates, scopeGate } from "../shared/pre-push.js";
import { type LearnedSettingsSource, settingValues } from "../shared/settings-values.js";
import { itemSizeCaps } from "../shared/size-caps.js"; import { departureLines, sessionDepartures } from "../shared/commands.js";
import type { Run, RunId, SourceRef, SourceType, Timestamp, WorkItem, WorkItemId, WorkItemPatch } from "../shared/types.js";
import { type LocalRoute, TRUSTED_GIT_ENV, baseRefspec, hasTool, prTitle, routeFor, runPushIntents } from "./worker-deps.js";
import type { AuthProvider, ExternalIdentity } from "../shared/auth-provider.js";
import type { Clock } from "../interfaces/clock.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import type { FactoryStore, SessionUpdate, StartSessionInput, StartSessionResult } from "../interfaces/factory-store.js";
import type { Sandbox, SandboxHandle } from "../shared/sandbox.js";
import { PREFLIGHT, STORE_BRANCH, type ToolBroker, type ToolCallContext } from "../shared/tool-broker.js";
import type { SessionReservation } from "../shared/stores/sessions.js";
import { folderState, progressRecorder, watchFolder } from "../worker/runner-git.js";
import { type SessionEnds, isTokenCount, openSession, pickSession, withTokens } from "./session-open.js";

// `factory session` (design §5, 2026-11-01): the owner's own LLM session on an item, as one `interactive` run. `finish`
// runs the worker's pre-push gates and `repo.test_command`, then stores the branch through the broker and records the
// push and PR as keyed intents outbound delivers (RFC 0015 M7; a local item: commits its local branch through the local
// broker, no PR, as the worker does); the
// controller applies the end like any run outcome. The LLM runs as the owner, outside the run-folder rule (an exception).
// Each command that holds the session's run mints its run passport from the lease token (design 05-interactive-sessions):
// start, and finish and abandon in their own CLI process, which revoke it; the broker checks every call against it.

/** The local record of an open session (under state_dir). Holds a lease token, never a credential or a passport token. */
export interface SessionFile { work_item_id: WorkItemId; run_id: RunId; token: number; branch: string; folder: { id: string; workdir: string; base_sha: string | null } }
export interface SessionFiles {
  read(id: WorkItemId): Promise<SessionFile | null>; list(): Promise<SessionFile[]>; write(file: SessionFile): Promise<void>; remove(id: WorkItemId): Promise<void>;
}

export interface SessionIssue { source: SourceRef; title: string; body: string; author: ExternalIdentity }
/** The configured repo's issue `number`, or null when there is none: `session start` creates its item. `type`: its items' source type. */
export interface IssueLookup { type: SourceType; issue(number: number): Promise<SessionIssue | null> }

/**
 * `toolEnv`: non-secret env for git and the test command. `owner`: the lease owner, `session:<host>:<pid>`, never a worker id.
 * `local`: the local broker and sandbox for local items, as the worker's (routeFor); absent: `broker` and `sandbox` serve every item.
 */
interface SessionDeps {
  store: FactoryStore; sandbox: Sandbox; broker: ToolBroker; scanner: EgressScanner; auth: AuthProvider; clock: Clock; config: FactoryConfig; log: Logger;
  files: SessionFiles; issues: IssueLookup; toolEnv: Readonly<Record<string, string>>; owner: string; learned?: LearnedSettingsSource; local?: LocalRoute;
  passports: SessionPassports;
  /** The run-side install cache folder (`<state_dir>/run-deps`); absent: the install command runs every start. */
  install_cache?: string;
  /** The host test slot for one finish (built by the composition root); absent: the checks run with no slot. */
  slot?: (run_id: RunId, progress?: (line: string) => void) => FinishSlot;
}

/**
 * The session run's passport in this process (RunPassports): `broker` and `local.broker` check every call against it.
 * The token stays in the process; the session file never holds it, so each command mints its own.
 */
export interface SessionPassports {
  begin(req: { run: string; lease_token: number; kind: string; item: string; project: string; branch: string; grants: readonly string[] }): Promise<unknown>;
  end(run: string, lease_token: number): void;
  revoke(run: string, lease_token: number, by: string, reason: string): Promise<void>;
}

/** A host test slot as the finish uses it: the checks run under it (round `interactive`) with `env` (the CPU share), renewed each heartbeat. */
export interface FinishSlot {
  readonly env: Readonly<Record<string, string>>;
  runChecks<R>(commands: GateEntry[], signal: AbortSignal, run: (cs: readonly GateEntry[], sig: AbortSignal) => Promise<{ results: R[]; failed: R | null }>, unwrap: undefined, round: "interactive"): Promise<{ results: R[]; failed: R | null }>;
  renew(): Promise<void>;
}

/** How long a reservation holds: a constant, no setting. Past it the item goes to triage as usual. */
export const RESERVATION_MS = 2 * 60 * 60 * 1000;

/** `ok: false`: refused, and nothing the command would write was written (a finish records its reasons only). */
export interface SessionResult { ok: boolean; lines: string[] }

const SESSION_STARTED = "session_started";
const MAX_PR_FILES = 500;
const refused = (...lines: string[]): SessionResult => ({ ok: false, lines });
const LOCAL_NEEDS_LOCAL_BROKER = "a local item is committed only through the local broker, and this session was given only the forge's; nothing goes to the forge for it";

export class Sessions {
  constructor(private readonly d: SessionDeps) {}

  /**
   * Opens a session on an issue number (`12`, `#12`) or a work item id, or refuses with nothing changed. `wait` (with
   * `spec`, on a NEW item): reserves the item and waits while running work shares its files (waitAndBegin); `progress`
   * gets the waiting lines at once, `signal` stops the wait.
   */
  async start(o: { target: string; person: ExternalIdentity; spec?: string; transcript?: string; wait?: boolean; signal?: AbortSignal; progress?: (line: string) => void }): Promise<SessionResult & { file?: SessionFile }> {
    const cfg = this.d.config;
    const settings = (project: string) => settingValues(project, cfg.settings, this.d.learned);
    // The spec first, with the triage parser: an invalid file refuses before anything is read or created.
    let spec = null;
    if (o.spec !== undefined) {
      const raw = jsonOrNull(o.spec);
      if (raw === null) return refused("refused: the --spec file is not JSON (use the triage output format)");
      const parsed = parseTriage(raw, settings(cfg.project.key));
      if (!parsed.ok) return refused(`refused: the --spec file is not a valid spec: ${parsed.error}`);
      if (parsed.value.phases) return refused("refused: the --spec file splits the work into phases; a session takes one spec");
      spec = parsed.value;
    }
    const transcript = o.transcript === undefined ? null : await this.transcript(o.transcript);
    if (transcript && "refuse" in transcript) return refused(transcript.refuse);

    const principal = await this.d.auth.resolve(o.person);
    if (!principal) return refused("refused: your account is not linked to a factory user");
    const allowed = await this.d.auth.authorize(principal, "approve_spec", { kind: "project", id: cfg.project.key });
    if (!allowed.allow) return refused(`refused: ${refusalReply(allowed.reason)}`);
    const actor = { kind: "user" as const, id: principal.user_id };

    const target = parseTarget(o.target);
    if (!target) return refused(`refused: ${JSON.stringify(o.target)} is neither an issue number nor a work item id`);
    let item = target.kind === "item"
      ? await this.d.store.getWorkItem(target.id)
      : await this.d.store.getWorkItemBySource(this.d.issues.type, `${cfg.repo.owner}/${cfg.repo.name}#${target.number}`);
    let created = false;
    if (!item && target.kind === "item") return refused(`refused: no work item ${target.id}`);
    if (!item && target.kind === "issue") {
      if (!spec) return refused(`refused: issue #${target.number} has no work item yet and a session needs allowed_paths: pass --spec <file>`);
      const issue = await this.d.issues.issue(target.number);
      if (!issue) return refused(`refused: there is no issue #${target.number} in ${cfg.repo.owner}/${cfg.repo.name}`);
      const author = await this.d.auth.resolve(issue.author);
      // Created as intake creates it, triage queued: if the start is refused below, triage goes on as usual.
      const fields = { source: issue.source, title: issue.title, requester_id: author?.user_id ?? principal.user_id, project: cfg.project.key, resources: [issue.source.link] };
      ({ item, created } = await this.d.store.createWorkItem({ ...fields, problem: `${issue.title}\n\n${issue.body}`.trim() }, actor, {
        enqueue: { kind: "triage", idempotency_key: `${issue.source.type}:${issue.source.id}:triage` },
      }));
    }
    const it = item!;
    // --wait reserves a NEW item for a spec of its own: anything else keeps today's refusal (design 05-interactive-sessions, 2026-11-21).
    const why = await this.startRefusal(it, spec !== null) ?? (o.wait && !spec ? "--wait applies only to a NEW item started with --spec <file>" : null);
    if (why) return refused(`refused: ${why}`);
    const ctx = { actor, created, transcript_url: transcript?.url ?? null, patch: (cur: WorkItem): WorkItemPatch => spec
      // A NEW item takes the owner's spec (as triage would write it); a RUNNING one keeps its approved spec.
      ? {
          problem: spec.problem, done_criteria: spec.done_criteria, desired_output: spec.desired_output, scope: spec.scope,
          allowed_paths: spec.allowed_paths, files_to_change: spec.files_to_change, stage: "RUNNING", blocked_on: "none", blocked_reason: null,
          tier: effectiveTier(spec.tier, floorTier(spec.allowed_paths, settings(cur.project).floors), cur.tier),
        }
      : { blocked_on: "none", blocked_reason: null } };
    if (!o.wait) {
      const r = await this.begin(it, ctx);
      if (!("busy" in r)) return r;
      await routeFor(this.d, it).sandbox.destroy(r.handle).catch(() => undefined);
      return refused(`refused: ${r.busy}`);
    }
    const held = await this.d.store.reserveItem({ id: it.id, owner: this.d.owner, ttl_ms: RESERVATION_MS });
    if (!held.ok) return refused(`refused: ${held.reason === "reserved" ? reservedBy(held.reservation) : "the item changed while the session was starting; run the command again"}`);
    return this.waitAndBegin(it, ctx, held.reservation, o);
  }

  /**
   * Tries the start every WAIT_POLL_MS (the injected Clock) while a running run of another item shares the item's files,
   * keeping the reservation and the run folder. Ends at the start, a refusal, the reservation's end, or `signal` (Ctrl-C),
   * which releases the reservation now; every end but the start leaves the item to triage as usual.
   */
  private async waitAndBegin(it: WorkItem, ctx: BeginContext, held: SessionReservation, o: { signal?: AbortSignal; progress?: (line: string) => void }): Promise<SessionResult & { file?: SessionFile }> {
    const sandbox = routeFor(this.d, it).sandbox;
    let handle: SandboxHandle | undefined;
    const end = async (...lines: string[]) => {
      await this.d.store.releaseReservation(it.id, this.d.owner);
      if (handle) await sandbox.destroy(handle).catch(() => undefined);
      return refused(...lines);
    };
    for (let cur = it, first = true; ; first = false) {
      const r = await this.begin(cur, ctx, handle);
      if (!("busy" in r)) return r.ok ? r : end(...r.lines);
      handle = r.handle;
      if (first) {
        this.d.log.info("session waits for its files", { work_item_id: it.id, expires_at: held.expires_at });
        o.progress?.(`waiting: ${r.busy}`);
        o.progress?.(`${it.id} is reserved for this session until ${held.expires_at}, so triage skips it; the session starts once no running run shares its files. Ctrl-C stops waiting and releases the item.`);
      }
      if (!(await this.d.clock.sleep(WAIT_POLL_MS, o.signal).then(() => true, () => false))) return end("stopped waiting: the reservation is released and the item goes to triage as usual");
      if ((await this.d.store.getReservation(it.id))?.owner !== this.d.owner) {
        return end(`refused: the reservation ended (it holds ${RESERVATION_MS / 3_600_000} hours at most); the item goes to triage as usual`);
      }
      const next = await this.d.store.getWorkItem(it.id);
      const why = next ? await this.startRefusal(next, true) : "the item is gone";
      if (why || !next) return end(`refused: ${why}`);
      cur = next;
    }
  }

  /** One start attempt with the item as it is now. `busy`: a running run of another item shares its files at the workers' cost (sessionHold); the run folder is kept for the next try. */
  private async begin(it: WorkItem, c: BeginContext, made?: SandboxHandle): Promise<(SessionResult & { file?: SessionFile }) | { busy: string; handle: SandboxHandle }> {
    const cfg = this.d.config;
    const patch = c.patch(it);
    const source = patch.done_criteria ? "owner" : await this.specSource(it.id);
    if ((patch.allowed_paths ?? it.allowed_paths).length === 0) return refused("refused: the item has no allowed_paths, so a session could not pass the scope gate");

    const branch = branchFor(it, cfg.branch_prefix);
    const handle = made ?? await routeFor(this.d, it).sandbox.create({ repo: cfg.repo.path, branch, base_ref: cfg.repo.base_branch });
    // A new folder gets its dependencies as a worker's does (installStep, the run-side cache); a kept folder from a busy-wait retry has them.
    if (!made) {
      const bad = await this.install(handle);
      if (bad) { await routeFor(this.d, it).sandbox.destroy(handle).catch(() => undefined); return bad; }
    }
    const { actor } = c;
    const r = await this.d.store.startSession({ id: it.id, expected_version: it.version, actor, patch, reason: SESSION_STARTED, detail: { spec_source: source }, owner: this.d.owner, lease_ms: cfg.lease_ms, transcript_url: c.transcript_url, ...(cfg.coordination ? { coordination: cfg.coordination } : {}) });
    if (!r.ok && r.reason === "overlap") return { busy: await this.storeRefusal(r), handle };
    if (!r.ok) {
      await routeFor(this.d, it).sandbox.destroy(handle).catch(() => undefined);
      return refused(`refused: ${await this.storeRefusal(r)}`);
    }
    const file: SessionFile = { work_item_id: it.id, run_id: r.run.id, token: r.run.lease!.token, branch, folder: { id: handle.id, workdir: handle.workdir, base_sha: handle.base_sha ?? null } };
    await this.d.files.write(file);
    await this.mintPassport(file, it);
    this.d.log.info("session started", { work_item_id: it.id, run_id: r.run.id, actor_id: actor.id, spec_source: source });
    const lines = [`interactive task started on ${it.id} (${it.source.id}), run ${r.run.id}, actor ${actor.id}`, `spec: ${source}${r.cancelled.length > 0 ? "; the queued triage run was cancelled" : ""}`];
    // Taking over: the store cancelled the queued implement-type runs only after every refusal check passed (design §5 Restarts).
    if (r.taken_over.length > 0) lines.push(`took over the item: cancelled the queued worker run${r.taken_over.length > 1 ? "s" : ""} ${r.taken_over.join(", ")}`);
    lines.push(`branch: ${branch}`, `run folder: ${handle.workdir}`, `lease until ${r.run.lease!.expires_at}; kept while this runs. Ctrl-C: the lease expires and the item is released.`);
    return { ok: true, file, lines: [...(c.created ? [`created work item ${it.id} for ${it.source.id}`] : []), ...lines, `finish with: factory interactive finish ${it.id}`] };
  }

  /** The install step in the new run folder, the way a worker's is; a refusal when it fails. */
  private async install(handle: SandboxHandle): Promise<SessionResult | null> {
    const cfg = this.d.config;
    const run = (commands: GateEntry[]) => runChecks({ sandbox: this.d.sandbox, handle, commands, env: { ...this.d.toolEnv }, timeout_ms: cfg.run_timeout_ms, signal: new AbortController().signal, redact: [] });
    const done = await installStep(cfg.repo, run, (go) => cachedInstall({ d: this.d }, handle, go));
    return done?.failed ? refused(`refused: the install step \`${commandText(done.failed.command)}\` ${done.failed.how}`) : null;
  }

  private async startRefusal(item: WorkItem, withSpec: boolean): Promise<string | null> {
    const { stage, blocked_on: on } = item;
    if (this.forgeForLocal(item)) return LOCAL_NEEDS_LOCAL_BROKER;
    if (stage === "CLOSED") return `the item is closed (${item.close_reason ?? "no reason"})`;
    if (stage === "REVIEW") return `the item is in review${item.change_ref !== null ? ` (PR #${item.change_ref})` : ""}; send changes as \`/revise <feedback>\` on the PR`;
    if (stage === "READY") return "the item waits for its spec to be approved: reply `/approve` on the issue first (or `/revise` to change the spec)";
    if (stage === "NEW" && on !== "none") return `the item is held (${on}: ${item.blocked_reason ?? ""})`;
    if (stage === "NEW" && !withSpec) return "the item has no spec yet: pass --spec <file>, or wait for triage and `/approve`";
    if (stage === "RUNNING" && on !== "none" && on !== "human") return `the item is blocked on ${on} (${item.blocked_reason ?? ""})`;
    if (stage !== "NEW" && withSpec) return "the item already has an approved spec; --spec applies only to a NEW item";
    const runs = await this.d.store.listRuns(item.id);
    const open = runs.find((r) => r.kind === INTERACTIVE && r.status === "running");
    if (open) return `the item already has an open session (run ${open.id})`;
    const w = runs.find((r) => IMPLEMENT_KINDS.includes(r.kind) && r.status === "running");
    return w ? `the item has a running ${w.kind} run (${w.id}); an interactive task and a worker never write one branch` : null;
  }

  private async storeRefusal(r: Exclude<StartSessionResult, { ok: true }>): Promise<string> {
    if (r.reason === "overlap") {
      const other = await this.d.store.getWorkItem(r.work_item_id);
      return `running work on ${other?.source.id ?? r.work_item_id} (run ${r.run_id}) overlaps at cost ${r.cost} (max_coordination_cost ${r.max_cost}): ${r.paths.join(", ")}`;
    }
    if (r.reason === "not_found" || r.reason === "version_conflict") return "the item changed while the session was starting; run the command again";
    if (r.reason === "reserved") return reservedBy(r.reservation);
    return r.reason === "session_open" ? `the item already has an open session (run ${r.run_id})` : `the item has an implement-type run (${r.run_id})`;
  }

  /** `owner` when the item's spec was set by a session start, else `triage`. */
  private async specSource(id: WorkItemId): Promise<"owner" | "triage"> {
    const last = (await this.d.store.listStateChanges(id)).filter((c) => c.changes.done_criteria !== undefined).at(-1);
    return last?.reason === SESSION_STARTED ? "owner" : "triage";
  }

  /**
   * Keeps the lease until `signal` aborts ("stopped") or a renewal is refused ("ended": finished, abandoned, reaped
   * or cancelled elsewhere). Stopping does not end the run: its lease runs out and the reaper writes `session_lost`.
   */
  async heartbeat(file: SessionFile, signal: AbortSignal): Promise<"stopped" | "ended"> {
    // The run folder watch (design 05-restarts): a listing, never git; stopped with the loop.
    const watching = new AbortController(), run = { id: file.run_id, lease: { token: file.token } };
    const w = { d: this.d, cfg: this.d.config }, progress = progressRecorder(this.d, run);
    void watchFolder(this.d.clock, AbortSignal.any([signal, watching.signal]), () => folderState(w, { id: file.folder.id, workdir: file.folder.workdir }), () => progress());
    try { return await this.renew(file, signal); } finally { watching.abort(); }
  }

  private async renew(file: SessionFile, signal: AbortSignal): Promise<"stopped" | "ended"> {
    while (await this.d.clock.sleep(this.d.config.heartbeat_ms, signal).then(() => true, () => false)) {
      if ((await this.d.store.heartbeat(file.run_id, file.token, this.d.config.lease_ms)).ok) continue;
      await this.d.files.remove(file.work_item_id);
      this.d.passports.end(file.run_id, file.token);
      return "ended";
    }
    this.d.passports.end(file.run_id, file.token);
    return "stopped";
  }

  /** The session run's passport in this process, from its lease token: the item, its branch and the session's forge tools. */
  private async mintPassport(file: SessionFile, item: WorkItem): Promise<void> {
    await this.d.passports.begin({ run: file.run_id, lease_token: file.token, kind: INTERACTIVE, item: item.id, project: item.project, branch: file.branch, grants: [] });
  }

  /** Revokes the passport this process minted for the session run (finish, abandon). */
  private revokePassport(file: SessionFile, reason: string): Promise<void> {
    return this.d.passports.revoke(file.run_id, file.token, this.d.owner, reason);
  }

  async status(id?: WorkItemId): Promise<SessionResult> {
    const f = await pickSession(this.d, id);
    if ("refuse" in f) return refused(f.refuse);
    const [run, item] = [await this.d.store.getRun(f.file.run_id), await this.d.store.getWorkItem(f.file.work_item_id)];
    if (!run || !item) return refused("the session's run or item is gone from the store");
    const last = run.last_finish;
    const blocked = item.blocked_on !== "none" ? `, blocked on ${item.blocked_on}: ${item.blocked_reason ?? ""}` : "";
    const finish = !last ? "none yet" : last.ok ? `${last.at} passed${last.pr_number === null ? "" : `, PR #${last.pr_number}`}` : `${last.at} refused: ${last.reasons.join("; ")}`;
    return { ok: true, lines: [
      `item: ${item.id} (${item.source.id}) ${item.stage}${blocked}`, `run: ${run.id} ${run.status}, actor ${run.actor_id ?? "unknown"}`,
      `lease: ${run.lease ? `expires ${run.lease.expires_at}` : "none (the session has ended)"}`, `branch: ${f.file.branch}; run folder: ${f.file.folder.workdir}`,
      `tokens: ${run.session_tokens ?? "none reported"}; notes: ${run.session_notes.length}; transcript: ${run.transcript_url ?? "none"}`, `last finish: ${finish}`,
    ] };
  }

  /** A note (egress-scanned; with `--departure` it waits for the owner's yes), `--tokens` and/or `--transcript` on the open session. A finding stores nothing. */
  async note(o: { id?: WorkItemId; text?: string; departure?: true; tokens?: number; transcript?: string }): Promise<SessionResult> {
    if (o.text === undefined && o.tokens === undefined && o.transcript === undefined) return refused("refused: give a note text, --tokens or --transcript");
    const open = await openSession(this.d, o.id);
    if ("refuse" in open) return refused(open.refuse);
    const update: SessionUpdate = {};
    if (o.text !== undefined) {
      const text = o.text.trim();
      if (!text) return refused("refused: the note is empty");
      const scan = await this.d.scanner.scan("comment", text);
      if (!scan.clean) return refused(`refused: the note was blocked by the leak scanner (${scan.findings.map((x) => x.rule).join(", ")}); nothing was stored`);
      update.note = text;
      if (o.departure) update.departure = true;
    }
    if (o.tokens !== undefined && !isTokenCount(o.tokens)) return refused("refused: --tokens takes a whole number of 0 or more");
    if (o.tokens !== undefined) update.tokens = o.tokens;
    if (o.transcript !== undefined) {
      const t = await this.transcript(o.transcript);
      if ("refuse" in t) return refused(t.refuse);
      update.transcript_url = t.url;
    }
    const r = await this.d.store.updateSession(open.file.run_id, open.file.token, update);
    return r.ok ? { ok: true, lines: [`stored on run ${r.run.id}: ${Object.keys(update).join(", ")}`] } : refused("refused: the session has ended; nothing was stored");
  }

  /**
   * The finish's checks, the full test command or one narrowed to more than 100 test files under a host test slot
   * (round `interactive`, as the worker's runs take one): waits on the store's poll, prints one wait line, renews the
   * slot each heartbeat and frees it at the end, also on a failure. `run` gets the slot's env, also for a smaller
   * narrowed command, which takes no slot. An abort while it waits ends with no results; the caller reads the signal.
   */
  private async checkUnderSlot<R>(run_id: RunId, commands: GateEntry[], signal: AbortSignal, progress: ((line: string) => void) | undefined, run: (cs: readonly GateEntry[], sig: AbortSignal, env: FinishSlot["env"]) => Promise<{ results: R[]; failed: R | null }>): Promise<{ results: R[]; failed: R | null }> {
    const { clock, config } = this.d;
    if (!this.d.slot) return run(commands, signal, {});
    const slot = this.d.slot(run_id, progress);
    const stop = new AbortController();
    const beat = (async () => {
      while (!stop.signal.aborted) {
        try { await clock.sleep(config.heartbeat_ms, stop.signal); } catch { return; }
        await slot.renew();
      }
    })();
    try {
      return await slot.runChecks(commands, signal, (cs, sig) => run(cs, sig, slot.env), undefined, "interactive");
    } catch (err) {
      if (signal.aborted) return { results: [], failed: null };
      throw err;
    } finally {
      stop.abort();
      await beat;
    }
  }

  /**
   * The gates in order: scope, size, floor, then `repo.test_command` in the run folder (skipped after a failed gate),
   * narrowed by `repo.test_selection` to the test files the diff reaches when that key is set.
   * Every diff (commits, gates, test selection) is against gateBase: only the item's own changes count.
   * A failure lists the reasons, records them as the last finish, keeps the session open and pushes nothing. All
   * pass: the branch stored through the item's broker, the push and PR recorded as keyed intents (a local item: its
   * local branch, no PR), then the run completes as succeeded; the controller moves the item to REVIEW with a review
   * run once outbound delivered the PR. Safe to run again after a refused store: nothing was recorded.
   */
  async finish(o: { id?: WorkItemId; tokens?: number; signal?: AbortSignal; progress?: (line: string) => void }): Promise<SessionResult> {
    const open = await withTokens(this.d, o);
    if ("refuse" in open) return refused(open.refuse);
    const { file, item } = open;
    const stored: SandboxHandle = { id: file.folder.id, workdir: file.folder.workdir };
    const handle = this.d.sandbox.reattach ? await this.d.sandbox.reattach(file.folder.id) : stored;
    if (!handle) return refused(`refused: the run folder ${file.folder.workdir} is gone`);
    const git = (args: string[]) => this.git(handle, args);
    const cfg = this.d.config;
    const reasons: string[] = [];
    let paths: string[] = [];
    let commits = 0;
    let base = "";
    try {
      const start = file.folder.base_sha ?? (await git(["rev-parse", "--verify", "--end-of-options", `origin/${cfg.repo.base_branch}^{commit}`])).trim();
      base = await this.gateBase(handle, item, start);
      const dirty = await git(["status", "--porcelain", "-z", "--untracked-files=normal"]);
      if (dirty.replace(/\0/g, "").trim() !== "") reasons.push("uncommitted changes in the run folder: commit or remove them (only commits are pushed)");
      commits = (await git(["rev-list", `${base}..HEAD`])).split("\n").filter(Boolean).length;
      if (commits === 0) reasons.push("no commits on the branch");
      const outside = await scopeGate(git, base, item.allowed_paths);
      if (outside.length > 0) reasons.push(`scope: files outside allowed_paths: ${outside.join(", ")}`);
      const s = settingValues(item.project, cfg.settings, this.d.learned);
      const gates = await diffGates(git, base, item, { ...s, ...(await itemSizeCaps(this.d.store, item.id, s)) }); // with the item's size caps (src/core/size-cap.ts)
      paths = gates.paths;
      if (gates.size !== null) reasons.push(`size: ${gates.size}`);
      if (gates.floor) {
        const hit = gates.floor.map((h) => h.path).join(", ");
        reasons.push(`floor: ${hit} need tier ${requiredTier(gates.floor)} (the item is tier ${item.tier ?? 1}); a session cannot raise the tier`);
      }
    } catch (err) {
      return this.refuseFinish(file, [`git: ${err instanceof NumstatError || err instanceof GitError ? err.message : "git failed"}`.slice(0, 500)]);
    }
    const test = commandText(cfg.repo.test_command);
    if (reasons.length > 0) return this.refuseFinish(file, reasons, [`tests: \`${test}\` not run (an earlier gate failed)`]);
    const signal = o.signal ?? new AbortController().signal;
    // The test command on the test files the branch's diff reaches, plus the always-run list (design §4, test
    // selection); a change to a global file, or no `repo.test_selection`: the whole command.
    const sel = new PrePushSelection(cfg.repo, (line) => this.d.log.info(line, { work_item_id: item.id, run_id: file.run_id }));
    const commands = await sel.commands([cfg.repo.test_command], git, base);
    const checked = await this.checkUnderSlot(file.run_id, commands, signal, o.progress, (cs, sig, env) => runChecks({ sandbox: this.d.sandbox, handle, commands: cs, env: { ...this.d.toolEnv, ...env }, timeout_ms: cfg.run_timeout_ms, signal: sig, redact: [] }));
    if (o.signal?.aborted) return this.refuseFinish(file, ["tests: stopped before they finished"]);
    if (checked.failed) {
      const shown = await this.failureLines(checked.failed.tail);
      return this.refuseFinish(file, [`tests: \`${test}\` ${checked.failed.how}`], shown.before, shown.after);
    }

    if (this.forgeForLocal(item)) return this.refuseFinish(file, [LOCAL_NEEDS_LOCAL_BROKER]);
    // Every gate passed: the store through the broker, which fences on this run's lease and scans what it sends.
    const ctx: ToolCallContext = { run_id: file.run_id, work_item_id: item.id, lease_token: file.token };
    const head = (await git(["rev-parse", "HEAD"])).trim();
    const { broker } = routeFor(this.d, item);
    // The branch goes to the factory repo; a forge item's push and PR are keyed intents outbound delivers (RFC 0015
    // M7), as an implement run's, and the controller puts the PR on the item when that delivery completes.
    // The broker checks the call against the run's passport, minted in this process from the lease token, revoked after.
    await this.mintPassport(file, item);
    // The finish runs in its own process, so its tool call is recorded by one direct write (design 05-restarts); best effort.
    await this.d.store.recordRunProgress(file.run_id, file.token, STORE_BRANCH).catch(() => undefined);
    const store = await broker.call(ctx, STORE_BRANCH, { workdir: handle.workdir, branch: file.branch, base_ref: cfg.repo.base_branch })
      .finally(() => this.revokePassport(file, "session finish called the broker"));
    if (!store.ok) return this.refuseFinish(file, [`push: ${store.error_code}: ${store.message}`.slice(0, 500)]);
    // The factory's own push, so the next poll does not take it for a person's (design 2026-11-01).
    if (!(await this.d.store.recordPushedHead(file.run_id, file.token, head)).ok) return refused("refused: the session ended while pushing");
    const lines = checkedLines(checked.results, { fixed: false });
    const content = store.content as { sha?: unknown; forge?: unknown };
    // The local broker's branch is the change itself: the review's input, and `factory merge` its merge.
    let pr_intent: string | null = null;
    if (content.forge === true) {
      const body = prBody(item, (await this.d.store.getRun(file.run_id))!, lines);
      const r = runPushIntents({
        host: this.d.owner.split(":")[1] ?? "", work_item_id: item.id, run_id: file.run_id, branch: file.branch,
        sha: typeof content.sha === "string" ? content.sha : head, base_ref: cfg.repo.base_branch, pr: { title: prTitle(item), body, labels: {} },
      });
      for (const intent of r.intents) await this.d.store.recordRunIntent(intent);
      pr_intent = r.pr;
    }
    await this.d.store.updateSession(file.run_id, file.token, { last_finish: { ok: true, reasons: [], pr_number: null } });
    const done = await this.d.store.completeRun(file.run_id, file.token, {
      status: "succeeded", summary: "interactive session finished",
      data: { pr_number: null, pr_url: null, commits, files: paths.slice(0, MAX_PR_FILES), ...(pr_intent ? { pr_pending: true, pr_intent } : {}), test_selection: sel.record() ?? undefined },
    });
    if (!done.ok) return refused(`refused: the session ended before it could complete; ${pr_intent === null ? "the branch is committed" : "the push and PR are queued"}`);
    await this.d.files.remove(item.id);
    await this.d.sandbox.destroy(handle).catch(() => undefined); // everything in it is on its branch now
    this.d.log.info("session finished", { work_item_id: item.id, run_id: file.run_id, pr_pending: pr_intent !== null });
    const sent = pr_intent === null ? `committed the local branch ${file.branch} (no push, no PR)` : `queued the push of ${file.branch} and its PR (outbound delivers them)`;
    return { ok: true, lines: [...lines, `${sent}; the item goes to review next`, ...(done.run ? departureLines(sessionDepartures(done.run).map((d) => d.text)) : [])] };
  }

  /** The run fails `abandoned`; the controller releases the item (abandonSession). */
  async abandon(o: { id?: WorkItemId; tokens?: number }): Promise<SessionResult> {
    // The session's passport, minted here from the lease token as the start's was, is revoked before the run ends.
    return abandonSession(this.d, o, async (file, item) => {
      await this.mintPassport(file, item);
      await this.revokePassport(file, "session abandoned");
    });
  }

  /**
   * `lines` print before the refusal and `after` below its reasons; only `reasons` is stored as the last finish, so a
   * failed test's output is printed once and never kept with the run.
   */
  private async refuseFinish(file: SessionFile, reasons: string[], lines: string[] = [], after: string[] = []): Promise<SessionResult> {
    await this.d.store.updateSession(file.run_id, file.token, { last_finish: { ok: false, reasons, pr_number: null } });
    return refused(...lines, "finish refused; the session stays open and nothing was pushed:", ...reasons.map((r) => `- ${r}`), ...after);
  }

  /**
   * A failed test command's failing files and output tail, for the person at the terminal (so a failure seen only
   * here can be found). Both pass the run_outcome egress scan first; a flagged tail is not shown.
   */
  private async failureLines(tail: string): Promise<{ before: string[]; after: string[] }> {
    if (tail.trim() === "") return { before: [], after: [] };
    if (!(await this.d.scanner.scan("run_outcome", tail)).clean) return { before: [], after: ["(the test output did not pass the egress scan, so it is not shown)"] };
    const files = failingTestFiles(tail);
    return {
      before: files.length > 0 ? [`failing test files: ${files.join(", ")}`] : [],
      after: ["test output (last lines):", ...tail.trimEnd().split("\n").map((l) => `    ${l}`)],
    };
  }

  /** Whether a local item would reach the forge's broker: no local route given and the broker is the forge's. Never allowed. */
  private forgeForLocal(item: WorkItem): boolean {
    const route = routeFor(this.d, item);
    return route.local && hasTool(route.broker, PREFLIGHT);
  }

  /**
   * The base the finish gates diff against, by the implement run's rule (syncBase): the base branch fetched from the
   * factory repo as the worker fetches it (`updateBase`, then `baseRefspec` into the run folder's `origin/<base>`).
   * When that tip moved forward from `start` (the base the session started on), the gates diff against the merge-base
   * of HEAD and the tip: the newest base commit the session merged or rebased onto (`start` itself when it took none), so
   * files only the base changed are not counted, though the base moved again after the merge. Else `start`, as before (also when the fetch fails: a local action never waits on the forge). Either way the gates see
   * the tree HEAD has against one base commit, so an edit made in a merge commit itself still counts.
   */
  private async gateBase(handle: SandboxHandle, item: WorkItem, start: string): Promise<string> {
    const { repo } = this.d.config;
    const route = routeFor(this.d, item);
    const run = (args: string[]) => this.d.sandbox.exec(handle, ["git", ...args], { env: { ...this.d.toolEnv, ...TRUSTED_GIT_ENV } });
    try {
      const fresh = await route.sandbox.updateBase({ repo: repo.path, base_ref: repo.base_branch });
      if (fresh === start) return start;
      if ((await run(["fetch", "--quiet", "--no-tags", repo.path, baseRefspec(this.d.config, route.local)])).exit_code !== 0) return start;
      const fetched = await run(["rev-parse", "--verify", "--end-of-options", `origin/${repo.base_branch}^{commit}`]);
      if (fetched.exit_code !== 0 || fetched.stdout.trim() !== fresh) return start;
      // Forward only from the session's own base; then the newest main commit the branch holds (its merge-base with the tip).
      if ((await run(["merge-base", "--is-ancestor", start, fresh])).exit_code !== 0) return start;
      const common = await run(["merge-base", "HEAD", fresh]);
      const held = common.stdout.trim();
      if (common.exit_code !== 0 || held === "") return start;
      return (await run(["merge-base", "--is-ancestor", start, held])).exit_code === 0 ? held : start;
    } catch (err) {
      this.d.log.warn("finish: the base fetch failed; the gates diff against the session's start base", { work_item_id: item.id, error: err instanceof Error ? err.message : "unknown" });
      return start;
    }
  }

  /** Trusted git in the run folder: the env ranks above the folder's own git config, as for the worker's calls. */
  private async git(handle: SandboxHandle, args: string[]): Promise<string> {
    const r = await this.d.sandbox.exec(handle, ["git", ...args], { env: { ...this.d.toolEnv, ...TRUSTED_GIT_ENV } });
    if (r.exit_code !== 0) throw new GitError(`git ${args[0] ?? ""}: ${r.stderr.trim()}`);
    return r.stdout;
  }

  /** An http or https URL that scans clean, or why not. */
  private async transcript(raw: string): Promise<{ url: string } | { refuse: string }> {
    const url = URL.canParse(raw.trim()) ? new URL(raw.trim()) : null;
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return { refuse: "refused: --transcript takes an http or https URL" };
    const scan = await this.d.scanner.scan("comment", url.href);
    if (scan.clean) return { url: url.href };
    return { refuse: `refused: the transcript URL was blocked by the leak scanner (${scan.findings.map((x) => x.rule).join(", ")}); nothing was stored` };
  }
}

class GitError extends Error {}

/** What begin() needs besides the item: the spec patch is rebuilt from the item each try, as it is then. */
interface BeginContext { actor: Extract<StartSessionInput["actor"], { kind: "user" }>; created: boolean; transcript_url: string | null; patch(item: WorkItem): WorkItemPatch }

/** How often a waiting start tries again. */
export const WAIT_POLL_MS = 15_000;

function reservedBy(r: SessionReservation): string {
  return `the item is reserved by a waiting session (${r.owner}) until ${r.expires_at}; that session starts it once its files are free`;
}

function jsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** `12`, `#12` → an issue number; `wi_…` → a work item id. */
export function parseTarget(s: string): { kind: "issue"; number: number } | { kind: "item"; id: WorkItemId } | null {
  const t = s.trim();
  const n = /^#?(\d+)$/.exec(t);
  if (n) return { kind: "issue", number: Number(n[1]) };
  return /^wi_[A-Za-z0-9]+$/.test(t) ? { kind: "item", id: t as WorkItemId } : null;
}

/**
 * The run fails `abandoned`; the controller releases the item. The remote branch and the run folder are kept. `session
 * abandon` and the session.release capability (design 05-interactive-sessions, 2026-12-11) both end a session here.
 * `before` runs on the open session, before its run ends: `session abandon` mints and revokes its passport there.
 */
export async function abandonSession(d: SessionEnds, o: { id?: WorkItemId; tokens?: number }, before?: (file: SessionFile, item: WorkItem) => Promise<void>): Promise<SessionResult> {
  const open = await withTokens(d, o);
  if ("refuse" in open) return refused(open.refuse);
  const { file, item } = open;
  await before?.(file, item);
  const done = await d.store.completeRun(file.run_id, file.token, { status: "failed", error_code: SESSION_ABANDONED, detail: "the person abandoned the session", infra: false });
  if (!done.ok) return refused("refused: the session has already ended");
  await d.files.remove(file.work_item_id);
  return { ok: true, lines: [`abandoned the session on ${file.work_item_id}; the controller releases the item (${SESSION_RELEASED})`, `the remote branch ${file.branch}, if pushed, and the run folder ${file.folder.workdir} are kept`] };
}

/** Newest commit time in session run `s`'s folder (`git log -1 --format=%cI`; design 05-alarms); null when not on this host or no commit. */
export async function sessionLastCommit(
  files: SessionFiles, run: (cmd: readonly string[], cwd: string) => Promise<{ exit_code: number | null; stdout: string }>, s: { run_id: RunId; work_item_id: WorkItemId },
): Promise<Timestamp | null> {
  const file = await files.read(s.work_item_id);
  if (!file || file.run_id !== s.run_id) return null;
  const r = await run(["git", "log", "-1", "--format=%cI"], file.folder.workdir).catch(() => null);
  const at = r && r.exit_code === 0 ? Date.parse(r.stdout.trim()) : Number.NaN;
  return Number.isNaN(at) ? null : (new Date(at).toISOString() as Timestamp);
}

function prBody(item: WorkItem, run: Run, checked: string[]): string {
  const issue = item.source.id.split("#")[1];
  const notes = run.session_notes.slice(-20).map((n) => `- ${n.text.replace(/\s+/g, " ").slice(0, 300)}`);
  return [
    `Made in an interactive session by \`${run.actor_id ?? "unknown"}\` (design §5, 2026-11-01). It passed the scope, size and floor gates and the test command before this push.`,
    ...(notes.length ? ["", "Session notes:", ...notes] : []),
    ...(run.transcript_url ? ["", `Transcript: ${run.transcript_url}`] : []),
    "", ...checked, "",
    ...(issue ? [`Closes #${issue}`, ""] : []),
    `Work item: \`${item.id}\``,
  ].join("\n");
}
