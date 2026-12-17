import { describe, expect, it } from "vitest";
import { DEFAULT_COORDINATION } from "../src/core/coordination.js";
import { Sessions, sessionLastCommit } from "../src/core/session.js";
import { alarmStep } from "../src/core/alarms.js";
import { ALARM_DEFAULTS, STALL_DEFAULTS } from "../src/core/config.js";
import { alarmCommand, alarmText } from "../src/ui/alarms.js";
import { systemActions } from "../src/ui/system-actions.js";
import { SIZE_CAP_APPROVED } from "../src/shared/size-caps.js";
import type { SplitLimits } from "../src/shared/split-rule.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { FakeAuth, FakeIssues, FakeSandbox, FakeSessionPassports, MemorySessionFiles } from "./helpers/fakes/runner.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { alice, cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { issue, newStore, system } from "./helpers/store.js";
import { join } from "node:path";
import { DECLARATIONS } from "../src/api/index.js";
import { FileSessionFiles } from "../src/session-cmd.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { STORE_BRANCH } from "../src/shared/tool-broker.js";
import { INTERACTIVE, SESSION_ABANDONED } from "../src/shared/policy.js";
import type { RunId, Timestamp, UserId, WorkItemId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { type ServerDeps, respond } from "../src/ui/server.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { claimNext } from "./helpers/bus-claim.js";
import { STRICT, W1, harness } from "./helpers/harness.js";
import { tempDir } from "./helpers/temp-dir.js";

// `session finish`'s size gate reads the item's size caps (src/core/size-cap.ts): the one-time cap of its latest size_cap_approved record when it has one,
// else the project settings (max_diff_lines 1500 in the test config).

/** An open session on a RUNNING item whose approval stored a size_cap_approved record with `cap` as its one-time cap, when given. */
async function openSession(cap: SplitLimits | null) {
  const { store } = await newStore(new FakeClock());
  const sandbox = new FakeSandbox();
  sandbox.changedFiles = ["src/a/x.ts"];
  const sessions = new Sessions({
    store, sandbox, broker: new FakeBroker(), scanner: cleanScanner, auth: new FakeAuth(), clock: new FakeClock(),
    config: { ...config, repo: { ...config.repo, install_command: ["sh", "-c", "exit 0"] }, coordination: DEFAULT_COORDINATION }, log: silent, files: new MemorySessionFiles(), issues: new FakeIssues({}),
    toolEnv: {}, owner: "session:host:1", passports: new FakeSessionPassports(),
  });
  const { item } = await store.createWorkItem({ ...issue(1), title: "Item 1" }, system);
  const record = cap && { actor: "local:me", sizes: { lines: 1, files: 1 }, project_cap: { max_diff_lines: 1500, max_diff_files: 40 }, one_time_cap: cap, note: "why" };
  const detail = record ? { detail: { [SIZE_CAP_APPROVED]: JSON.stringify(record) } } : {};
  const r = await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "seed", patch: { stage: "RUNNING", allowed_paths: ["src/a/"], tier: 2, done_criteria: ["x"] }, ...detail });
  if (!r.ok) throw new Error(r.reason);
  expect((await sessions.start({ target: item.id, person: alice })).ok).toBe(true);
  sandbox.numstat = "1501\t0\tsrc/a/x.ts\0"; // one line over the project's max_diff_lines
  return { sessions, store, sandbox, item };
}

describe("session finish: the item's size caps", () => {
  it("without a one-time cap: the project's max_diff_lines refuses the finish", async () => {
    const r = await (await openSession(null)).sessions.finish({});
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("size: the diff changes 1501 lines (limit max_diff_lines = 1500)");
  });

  it("with a one-time cap: the item's cap is the limit", async () => {
    const r = await (await openSession({ max_diff_lines: 3000, max_diff_files: 60 })).sessions.finish({});
    expect(r.lines.join("\n")).not.toContain("size:");
  });

  it("a finish that passes its gates records STORE_BRANCH as the run's last_tool (design 05-restarts)", async () => {
    const { sessions, store, sandbox, item } = await openSession(null);
    sandbox.numstat = "1\t0\tsrc/a/x.ts\0";
    const run = (await store.listRuns(item.id)).find((r) => r.kind === INTERACTIVE)!;
    const r = await sessions.finish({});
    expect(r.lines.join("\n")).not.toContain("refused");
    const [row] = await storeSql(store).all("SELECT last_tool FROM worker_runs WHERE id = ?", [run.id]);
    expect(row).toEqual({ last_tool: STORE_BRANCH });
  });
});

// A session hold is a stored claim decision (design 05-interactive-sessions, 2026-12-11): held, holder_kind session,
// naming the session's item; hold_policy never applies; it holds back no other run; it goes when the session ends.
const ALL = ["triage", "implement", "review", "update", "resolve", "interactive"] as const;
/** An open session on item 1 and item 2's queued implement run, which it holds once a claim looks. */
async function held(coordination = STRICT) {
  const h = await harness({ coordination });
  const it0 = await h.running(1, ["src/a/"]);
  expect((await h.start(it0.id)).ok).toBe(true);
  const it2 = await h.running(2, ["src/a/y.ts", "src/c/"]);
  await h.enqueue(it2, "implement", "i2");
  const claim = () => claimNext(h.store, h.clock, W1, ALL, { coordination });
  const decision = async (id: WorkItemId) => (await h.store.listClaimDecisions(id)).at(-1) ?? null;
  return { ...h, it0, it2, claim, decision };
}

describe("a run an open session holds", () => {
  it("stores a held decision with holder_kind session naming the session's item", async () => {
    const h = await held();
    expect(await h.claim()).toBeNull();
    expect(await h.decision(h.it2.id)).toMatchObject({ decision: "held", holder_kind: "session", holder_work_item_id: h.it0.id, holder_ref: "#1" });
  });

  it("hold_policy never times it out or allows the overlap: it stays held until the session ends", async () => {
    for (const hold_policy of [{ mode: "run" }, { mode: "run_after_minutes", minutes: 1 }] as const) {
      const h = await held({ ...STRICT, hold_policy });
      expect(await h.claim()).toBeNull();
      h.clock.advance(60 * 60_000);
      expect(await h.claim()).toBeNull();
      expect((await h.decision(h.it2.id))?.decision).toBe("held");
    }
  });

  it("holds back no other queued run that overlaps it", async () => {
    const h = await held();
    expect(await h.claim()).toBeNull();
    const it3 = await h.running(3, ["src/c/"]); // overlaps it2 only, not the session
    await h.enqueue(it3, "implement", "i3");
    expect((await h.claim())?.work_item_id).toBe(it3.id);
  });

  it("when the session ends, the next claim deletes its decision and takes the run", async () => {
    const h = await held();
    expect(await h.claim()).toBeNull();
    await h.sessions.abandon({ id: h.it0.id });
    expect((await h.claim())?.work_item_id).toBe(h.it2.id);
    expect(await h.decision(h.it2.id)).toBeNull();
  });

  it("with no open session, a claim writes no claim decision", async () => {
    const h = await harness();
    const it2 = await h.running(2, ["src/a/"]);
    await h.enqueue(it2, "implement", "i2");
    expect((await claimNext(h.store, h.clock, W1, ALL, { coordination: STRICT }))?.work_item_id).toBe(it2.id);
    expect(await h.store.listClaimDecisions(it2.id)).toEqual([]);
  });
});

// The idle-session alarm (design 05-alarms): a session that holds queued runs with no new commit for session_idle_hours
// stores one session_idle alert per session run, whose Needs-you row releases the session's item.
describe("the idle-session alarm", () => {
  const HOUR = 60 * 60_000;
  const settings = { ...ALARM_DEFAULTS, probe_interval_ms: STALL_DEFAULTS.probe_interval_ms, session_idle_hours: 2 };
  async function idle() {
    const h = await held();
    expect(await h.claim()).toBeNull(); // the claim stores the session hold on it2's run
    const [s] = await h.store.listSessionHolds();
    const own = async () => (await h.store.listAlerts({ limit: 50 })).filter((a) => a.pattern === "session_idle");
    const step = (lastCommit?: () => Promise<Timestamp | null>) =>
      alarmStep({ store: h.store, scanner: cleanScanner, clock: h.clock, log: silent, project: "p", ...(lastCommit ? { lastCommit } : {}) }, settings);
    return { ...h, s: s!, own, step };
  }

  it("listSessionHolds names the open session's own run and item, and nothing once the session ends", async () => {
    const h = await idle();
    const [run] = (await h.store.listRuns(h.it0.id)).filter((r) => r.kind === INTERACTIVE);
    expect(h.s).toEqual({ run_id: run!.id, work_item_id: h.it0.id, started_at: run!.started_at });
    await h.sessions.abandon({ id: h.it0.id });
    expect(await h.store.listSessionHolds()).toEqual([]);
  });

  it("past the setting with no commit: one alert keyed on the session run, and a second poll stores none", async () => {
    const h = await idle();
    h.clock.advance(HOUR);
    expect(await h.step()).toEqual([]);
    h.clock.advance(HOUR + 30 * 60_000);
    const [a] = await h.step();
    expect(a).toMatchObject({ pattern: "session_idle", pattern_key: `session_idle:${h.s.run_id}`, error_code: "session_idle", count: 2 });
    h.clock.advance(HOUR);
    expect(await h.step()).toEqual([]);
    expect(await h.own()).toHaveLength(1);
    expect(alarmText(a!)).toContain("release it");
    expect(alarmCommand(a!)).toContain("Release");
    // Its Needs-you row: the sentence, and the item its Release posts to session.release.
    const rows = await systemActions({ store: h.store, factory: null, deps: {}, now: h.clock.now(), dashboardRev: null });
    expect(rows).toContainEqual(expect.objectContaining({ code: "alarm", alert_id: a!.id, pattern: "session_idle", release_item: h.it0.id }));
    // Released: the session run is no longer running, so its row leaves Needs you.
    await h.sessions.abandon({ id: h.it0.id });
    const after = await systemActions({ store: h.store, factory: null, deps: {}, now: h.clock.now(), dashboardRev: null });
    expect(after.filter((r) => r.alert_id === a!.id)).toEqual([]);
  });

  it("counts from the last commit when one is read", async () => {
    const h = await idle();
    h.clock.advance(3 * HOUR);
    const commit = new Date(h.clock.now().getTime() - HOUR).toISOString() as Timestamp;
    expect(await h.step(async () => commit)).toEqual([]);
    h.clock.advance(HOUR);
    expect((await h.step(async () => commit))[0]?.count).toBe(2);
  });

  it("a commit older than the session (the base its folder sits on) counts from the session start", async () => {
    const h = await idle();
    const base = new Date(Date.parse(h.s.started_at) - 3 * HOUR).toISOString() as Timestamp;
    expect(await h.step(async () => base)).toEqual([]);
    h.clock.advance(HOUR);
    expect(await h.step(async () => base)).toEqual([]);
    h.clock.advance(HOUR);
    expect((await h.step(async () => base))[0]?.count).toBe(2);
  });

  it("sessionLastCommit reads git in this host's run folder of that session run, and null otherwise", async () => {
    const files = new MemorySessionFiles();
    const s = { run_id: "run_1" as RunId, work_item_id: "wi_1" as WorkItemId };
    const calls: { cmd: readonly string[]; cwd: string }[] = [];
    const run = async (cmd: readonly string[], cwd: string) => { calls.push({ cmd, cwd }); return { exit_code: 0, stdout: "2026-12-14T09:00:00+09:00\n" }; };
    expect(await sessionLastCommit(files, run, s)).toBeNull();
    await files.write({ work_item_id: s.work_item_id, run_id: s.run_id, token: 1, branch: "b", folder: { id: "f", workdir: "/w", base_sha: null } });
    expect(await sessionLastCommit(files, run, s)).toBe("2026-12-14T00:00:00.000Z");
    expect(calls).toEqual([{ cmd: ["git", "log", "-1", "--format=%cI"], cwd: "/w" }]);
    expect(await sessionLastCommit(files, run, { ...s, run_id: "run_2" as RunId })).toBeNull();
    expect(await sessionLastCommit(files, async () => ({ exit_code: 128, stdout: "" }), s)).toBeNull();
    expect(await sessionLastCommit(files, async () => { throw new Error("no folder"); }, s)).toBeNull();
  });
});

// session.release (Release, permission owner): ends the open session through abandonSession, as `session abandon`.
describe("the session.release capability", () => {
  async function release(owner: boolean) {
    const h = await harness();
    const it0 = await h.running(1, ["src/a/"]);
    const r = await h.start(it0.id);
    const dir = tempDir("sf-release-");
    await new FileSessionFiles(join(dir, "sessions")).write(r.file!); // this machine's session file, under the state folder
    await h.store.claimOwner("local:owner" as UserId);
    const pauses: UiPauses = {
      principal: async () => (owner ? "local:owner" : "local:other") as UserId,
      authorize: async () => (owner ? { allow: true } : { allow: false, reason: "Only the owner." }), csrfToken: newCsrfToken(), log: silent,
    };
    const d = { store: h.store, scanner: cleanScanner, clock: h.clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], h.clock), pauses, migrate: { stateDir: dir } } as unknown as ServerDeps;
    const res = await respond(d, {
      method: "POST", url: "/api/v1/sessions/release", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken,
      body: JSON.stringify({ work_item_id: it0.id }),
    });
    return { status: res.status, run: (await h.runs(it0.id, "interactive"))[0]! };
  }

  it("is declared once as POST, permission owner, and the owner's call abandons the session", async () => {
    expect(DECLARATIONS.filter((c) => c.id === "session.release")).toMatchObject([{ method: "POST", permission: "owner", path: "/api/v1/sessions/release" }]);
    const { status, run } = await release(true);
    expect(status).toBe(200);
    expect(run.outcome).toMatchObject({ status: "failed", error_code: SESSION_ABANDONED });
  });

  it("refuses anyone but the owner and leaves the session open", async () => {
    const { status, run } = await release(false);
    expect(status).toBe(403);
    expect(run.status).toBe("running");
  });
});
