import { describe, expect, it } from "vitest";
import { Router, type ControllerUnits } from "../src/controller/index.js";
import { Kernel } from "../src/controller/units/kernel.js";
import mainChecksUnit from "../src/controller/units/main-checks/main-checks.unit.js";
import type { ControllerDeps } from "../src/core/controller-deps.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { LocalForge } from "../src/impl/forge/local-forge.js";
import { GitHubRateLimitError } from "../src/impl/github/github-client.js";
import { GitHubForge } from "../src/impl/github/github-forge.js";
import type { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import type { Forge } from "../src/shared/forge.js";
import { tickAt } from "../src/shared/ticks/tick-generator.js";
import type { Run, UserId, WorkItem } from "../src/shared/types.js";
import { alarmFullText, alarmsFor, openAlarms } from "../src/ui/alarms.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { RecordingGitHubClient } from "./helpers/github.js";
import { newStore } from "./helpers/store.js";

// Main's own checks on GitHub (design 05-alarms, main_checks): the main-checks unit reads the pushes to main once per
// 5-minute slot through the real GitHub forge over a fake GitHub, keeps one alarm while main fails and clears it on green.

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse("2026-12-12T12:00:00.000Z");

type CheckRun = { id: number; name: string; status: string; conclusion: string | null; completed_at: string | null; html_url: string; output: { annotations_count: number } };
type Push = { sha: string; at: string; runs: CheckRun[] };

const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

/** GitHub's activity list, check runs, statuses and annotations for `main`. */
class FakeGitHub extends RecordingGitHubClient {
  /** Newest first. */
  pushes: Push[] = [];
  notes: Record<number, string[]> = {};
  error: Error | null = null;
  budgetLow = false;
  private ids = 0;
  override lowBudget() { return this.budgetLow; }
  push(sha: string, at: number, runs: CheckRun[] = []) { this.pushes.unshift({ sha, at: iso(at), runs }); }
  /** A check run of `name`; `conclusion` null: still running. `note`: the annotation GitHub leaves on a stopped job. */
  check(name: string, conclusion: string | null, at: number, note?: string): CheckRun {
    const id = ++this.ids;
    if (note) this.notes[id] = [note];
    return { id, name, status: conclusion === null ? "in_progress" : "completed", conclusion, completed_at: conclusion === null ? null : iso(at), html_url: `https://github.com/o/r/runs/${id}`, output: { annotations_count: note ? 1 : 0 } };
  }
  timedOut(name: string, at: number) { return this.check(name, "cancelled", at, "The job has exceeded the maximum execution time of 20m0s"); }
  superseded(name: string, at: number) { return this.check(name, "cancelled", at, "Canceling since a higher priority waiting request for test-refs/heads/main exists"); }
  override async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    this.calls.push({ method, path, body });
    if (this.error) throw this.error;
    const bare = path.split("?")[0]!;
    if (bare === "/repos/o/r/activity") return this.pushes.map((p) => ({ after: p.sha, timestamp: p.at, activity_type: "push" })) as T;
    const notes = /^\/repos\/o\/r\/check-runs\/(\d+)\/annotations$/.exec(bare);
    if (notes) return (this.notes[Number(notes[1])] ?? []).map((message) => ({ message })) as T;
    const m = /^\/repos\/o\/r\/commits\/([^/]+)\/(check-runs|status)$/.exec(bare);
    const runs = this.pushes.find((p) => p.sha === m?.[1])?.runs;
    if (m && runs) return (m[2] === "status" ? { statuses: [] } : { total_count: runs.length, check_runs: runs }) as T;
    throw new Error(`unexpected ${method} ${path}`);
  }
}

async function controller(forge?: Forge) {
  const gh = new FakeGitHub();
  const { store: s, clock } = await newStore(new FakeClock(new Date(START)));
  const store = s as SqlFactoryStore;
  const warned: string[] = [];
  const log = { ...silent, warn: (m: string) => void warned.push(m) };
  const github = new GitHubForge(gh, { owner: "o", name: "r" }, "factory/", "main", { postComment: async () => ({ url: null }), setStatus: async () => undefined });
  const deps = { store, clock, config, scanner: cleanScanner, log, auth: {}, settings: { values: () => ({}), config: () => config }, forge: forge ?? github } as unknown as ControllerDeps;
  const none = async () => { throw new Error("no message is written"); };
  const k = new Kernel(deps, { record: none, announce: none, emit: none, actions: none, byKey: none }, { beforeMerge: none });
  const r = new Router([mainChecksUnit] as unknown as ControllerUnits, k, {
    kinds: [], messages: [], guard: async (_w, fn) => fn(), reader: k.reader, commit: (d) => k.commit(d), now: () => tickAt("event", 1, clock.now().getTime()),
  });
  const poll = () => r.step("main checks", tickAt("poll", 1, clock.now().getTime()));
  return {
    gh, store, clock, warned, poll,
    now: () => clock.now().getTime(),
    later: async (ms = 5 * MIN) => { clock.advance(ms); await poll(); },
    alerts: async () => store.listAlerts({ limit: 100 }),
    open: async () => (await openAlarms(store, clock.now())).map(alarmFullText),
  };
}

describe("main fails its checks on GitHub", () => {
  it("raises one alarm that names the failed check, the first failing commit, the last passing commit and the run", async () => {
    const c = await controller();
    c.gh.push("a".repeat(40), START - 60 * MIN, [c.gh.check("test", "success", START - 40 * MIN)]);
    c.gh.push("b".repeat(40), START - 30 * MIN, [c.gh.check("test", "failure", START - 10 * MIN), c.gh.check("responsive", "success", START - 20 * MIN)]);
    await c.poll();
    expect(await c.alerts()).toMatchObject([{ pattern: "main_checks", pattern_key: "main_checks:main" }]);
    expect(await c.open()).toEqual([
      "Alarm: main is not passing its checks on GitHub; nothing is stopped, but it needs a fix: " +
        `test failed; first failing commit: ${"b".repeat(12)}; last passing commit: ${"a".repeat(12)}; run: https://github.com/o/r/runs/2`,
    ]);
  });

  it("further failing commits update the one alarm, which stays open past the 6-hour alert window", async () => {
    const c = await controller();
    c.gh.push("good", START - 60 * MIN, [c.gh.check("test", "success", START - 40 * MIN)]);
    c.gh.push("bad1", START - 30 * MIN, [c.gh.check("test", "failure", START - 10 * MIN)]);
    await c.poll();
    const [first] = await c.alerts();
    c.gh.push("bad2", c.now(), [c.gh.check("lint", "failure", c.now() + 2 * MIN)]);
    await c.later();
    await c.later(7 * HOUR);
    const alerts = await c.alerts();
    expect(alerts.map((a) => a.id)).toEqual([first!.id]);
    expect(alerts[0]!.detail).toBe("lint failed; first failing commit: bad1; last passing commit: good; run: https://github.com/o/r/runs/3");
    expect(await c.open()).toHaveLength(1);
  });

  it("says so when no passing commit is among the pushes it read", async () => {
    const c = await controller();
    for (let i = 0; i < 7; i++) c.gh.push(`bad${i}`, START - (70 - 10 * i) * MIN, [c.gh.check("test", "failure", START - (65 - 10 * i) * MIN)]);
    await c.poll();
    expect((await c.alerts())[0]!.detail).toContain("first failing commit: bad2 or earlier; last passing commit: none in the last 5 pushes");
  });

  it("a job stopped by its time limit raises the alarm, though GitHub calls it cancelled; one a newer push cancelled does not", async () => {
    const c = await controller();
    c.gh.push("good", START - 90 * MIN, [c.gh.check("test", "success", START - 70 * MIN)]);
    c.gh.push("replaced", START - 60 * MIN, [c.gh.check("responsive", "success", START - 55 * MIN), c.gh.superseded("test", START - 50 * MIN)]);
    await c.poll();
    expect(await c.alerts()).toEqual([]);
    c.gh.push("slow", START - 30 * MIN, [c.gh.check("responsive", "success", START - 20 * MIN), c.gh.timedOut("test", START - 10 * MIN)]);
    await c.later();
    expect((await c.alerts()).map((a) => a.detail)).toEqual([expect.stringMatching(/^test \(stopped by its time limit\) failed; first failing commit: slow; last passing commit: good;/)]);
  });

  it("a passing run clears the alarm; a commit with no finished check yet does not", async () => {
    const c = await controller();
    c.gh.push("bad", START - 30 * MIN, [c.gh.check("test", "failure", START - 10 * MIN)]);
    await c.poll();
    c.gh.push("fix", c.now());
    await c.later();
    c.gh.pushes[0]!.runs = [c.gh.check("test", null, 0)];
    await c.later();
    expect(await c.open()).toHaveLength(1);
    c.gh.pushes[0]!.runs = [c.gh.check("test", "success", c.now())];
    await c.later();
    expect(await c.open()).toEqual([]);
    c.gh.push("bad-again", c.now(), [c.gh.check("test", "failure", c.now() + MIN)]);
    await c.later();
    expect(await c.open()).toHaveLength(1);
  });

  it("an alarm the owner dismissed comes back only when a newer run fails", async () => {
    const c = await controller();
    c.gh.push("bad", START - 30 * MIN, [c.gh.check("test", "failure", START - 10 * MIN)]);
    await c.poll();
    c.clock.advance(MIN);
    await c.store.dismissAlert((await c.alerts())[0]!.id, "local:owner" as UserId);
    await c.later();
    await c.later(7 * HOUR);
    expect(await c.open()).toEqual([]);
    c.gh.push("worse", c.now(), [c.gh.check("test", "failure", c.now() + MIN)]);
    await c.later();
    expect(await c.open()).toHaveLength(1);
  });
});

describe("no run finishes on main", () => {
  it("says so once commits have waited 3 hours, even when each push cancels the run before it", async () => {
    const c = await controller();
    c.gh.push("good", START - 20 * MIN, [c.gh.check("test", "success", START - 5 * MIN)]);
    for (let i = 0; i < 12; i++) {
      c.gh.push(`c${i}`, c.now(), [c.gh.superseded("test", c.now() + 10 * MIN)]);
      await c.later(15 * MIN);
      if (i === 10) expect(await c.alerts()).toEqual([]); // 2 hours 45 minutes
    }
    expect((await c.alerts()).map((a) => a.detail)).toEqual(["no run has finished on main for 3 hours while new commits arrive; the newest is commit c11"]);
    c.gh.push("done", c.now(), [c.gh.check("test", "success", c.now() + MIN)]);
    await c.later();
    expect(await c.open()).toEqual([]);
  });

  it("counts the 3 hours from the last finished run, not from the push after it", async () => {
    const c = await controller();
    c.gh.push("evening", START - 10 * HOUR, [c.gh.check("test", "success", START - 10 * HOUR + 20 * MIN)]);
    c.gh.push("morning", START - MIN, [c.gh.check("test", null, 0)]);
    await c.poll();
    expect((await c.alerts()).map((a) => a.detail)).toEqual(["no run has finished on main for 3 hours while new commits arrive; the newest is commit morning"]);
  });

  it("raises nothing when no commit was pushed after the last finished run", async () => {
    const c = await controller();
    c.gh.push("evening", START - 10 * HOUR, [c.gh.check("test", "success", START - 10 * HOUR + 20 * MIN)]);
    await c.poll();
    expect(await c.alerts()).toEqual([]);
  });

  it("a repository with no checks raises nothing", async () => {
    const c = await controller();
    for (let i = 0; i < 8; i++) c.gh.push(`c${i}`, START - (40 - i) * HOUR);
    await c.poll();
    expect(await c.alerts()).toEqual([]);
  });
});

describe("what it costs, and when GitHub is not there", () => {
  it("reads once per 5-minute slot, and nothing past the newest passing commit", async () => {
    const c = await controller();
    c.gh.push("old", START - 60 * MIN, [c.gh.check("test", "success", START - 40 * MIN)]);
    c.gh.push("new", START - 30 * MIN, [c.gh.check("test", "success", START - 10 * MIN)]);
    await c.poll();
    await c.later(MIN);
    expect(c.gh.calls.map((x) => `${x.method} ${x.path}`)).toEqual([
      "GET /repos/o/r/activity?ref=refs%2Fheads%2Fmain&per_page=20",
      "GET /repos/o/r/commits/new/check-runs?per_page=100&page=1",
      "GET /repos/o/r/commits/new/status?per_page=100",
    ]);
  });

  it("GitHub unreachable or rate limited: the step goes on, no alarm is raised or cleared, and the next read waits for the next slot", async () => {
    const c = await controller();
    c.gh.push("bad", START - 30 * MIN, [c.gh.check("test", "failure", START - 10 * MIN)]);
    c.gh.error = new Error("connect ECONNREFUSED");
    await c.poll();
    await c.later(MIN);
    expect(await c.alerts()).toEqual([]);
    expect([c.gh.calls.length, c.warned]).toEqual([1, ["reading main's checks failed"]]);
    c.gh.error = null;
    await c.later();
    expect(await c.open()).toHaveLength(1);
    c.gh.error = new GitHubRateLimitError(403, "rate limited", iso(START + HOUR));
    await c.later();
    expect(await c.open()).toHaveLength(1);
  });

  it("under the request budget GitHub is not called", async () => {
    const c = await controller();
    c.gh.push("bad", START - 30 * MIN, [c.gh.check("test", "failure", START - 10 * MIN)]);
    c.gh.budgetLow = true;
    await c.poll();
    expect([c.gh.calls, await c.alerts()]).toEqual([[], []]);
  });

  it("with the GitHub plugin off nothing is read and no alarm is raised", async () => {
    const c = await controller(new LocalForge("factory/"));
    await c.poll();
    expect([c.gh.calls, c.warned, await c.alerts()]).toEqual([[], [], []]);
  });

  it("the alarm holds up no item", async () => {
    const c = await controller();
    c.gh.push("bad", START - 30 * MIN, [c.gh.check("test", "failure", START - 10 * MIN)]);
    await c.poll();
    const run = { kind: "implement", status: "running", finished_at: null, outcome: null } as unknown as Run;
    expect(alarmsFor(await openAlarms(c.store, c.clock.now()), { id: "wi_1", stage: "RUNNING" } as unknown as WorkItem, [run, { ...run, finished_at: iso(START) } as Run])).toEqual([]);
  });
});
