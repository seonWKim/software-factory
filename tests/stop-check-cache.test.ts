import { describe, expect, it } from "vitest";
import type { StopCheckResult, StopCheckResults } from "../src/shared/agent-runner.js";
import type { RunId, WorkItemId } from "../src/shared/types.js";
import { stopCheckResults } from "../src/worker/stop-check-results.js";
import { GATES, MODES, answerer, drive, setup, stopper } from "./helpers/gate-hooks-fixture.js";
import { newStore } from "./helpers/store.js";

// Stop check results per head commit (design 04-pre-push-gates): a finished Stop check of the check list is stored per
// work item, head commit and check list; a later stop on that clean head (a resume, the fix step) reuses it and runs
// no check. A check past its limit stores nothing.

/** An in-memory result store that keeps the first result of a key, as the store's conditional insert does. */
function memoryResults() {
  const rows = new Map<string, StopCheckResult>();
  const results: StopCheckResults = {
    get: async (head, checks) => rows.get(`${head}|${checks}`) ?? null,
    put: async (head, checks, r) => {
      const k = `${head}|${checks}`;
      if (rows.has(k)) return false;
      rows.set(k, r);
      return true;
    },
  };
  return { rows, results };
}

/** The gate hooks fixture with `results`, a head commit `head` and a working tree whose `git status` prints `dirty`. */
function withResults(results: StopCheckResults, git: { head: string; dirty?: string }) {
  const f = setup("implement", { ...GATES, results });
  const exec = f.sandbox.exec.bind(f.sandbox);
  f.sandbox.exec = async (h, cmd, o) => {
    const args = cmd.slice(1).join(" ");
    if (cmd[0] === "git" && args === "rev-parse HEAD") return { exit_code: 0, signal: null, stdout: `${git.head}\n`, stderr: "", timed_out: false };
    if (cmd[0] === "git" && args === "--no-optional-locks status --porcelain") {
      f.sandbox.commands.push(cmd.join(" "));
      return { exit_code: 0, signal: null, stdout: git.dirty ?? "", stderr: "", timed_out: false };
    }
    return exec(h, cmd, o);
  };
  return f;
}

const npm = (f: ReturnType<typeof setup>) => f.sandbox.commands.filter((c) => c.startsWith("npm"));

for (const mode of MODES) describe(`Stop check results per head (${mode})`, () => {
  it("a passed check is stored, and a later stop on the same head passes without running the check list", async () => {
    const m = memoryResults();
    const first = withResults(m.results, { head: "h1" });
    first.sandbox.agent = stopper([]);
    await drive(first, mode);
    expect(npm(first)).toEqual(["npm run typecheck", "npm test"]);
    expect([...m.rows.values()]).toEqual([{ passed: true }]);

    const resumed = withResults(m.results, { head: "h1" });
    const reasons: string[] = [];
    resumed.sandbox.agent = stopper(reasons);
    await drive(resumed, mode);
    expect(reasons).toEqual([]);
    expect(npm(resumed)).toEqual([]);
  });

  it("a failed check is stored with its reason, and a later stop on the same head blocks with it without running a check", async () => {
    const m = memoryResults();
    const first = withResults(m.results, { head: "h1" });
    first.sandbox.checks["npm test"] = { exit: 1, out: "FAIL tests/a.test.ts" };
    const firstReasons: string[] = [];
    first.sandbox.agent = async (a) => void firstReasons.push((await a.stop())!);
    await drive(first, mode);
    const [stored] = [...m.rows.values()];
    expect(stored).toMatchObject({ passed: false, check: "npm test" });

    const resumed = withResults(m.results, { head: "h1" });
    const reasons: string[] = [];
    resumed.sandbox.agent = async (a) => void reasons.push((await a.stop())!);
    const result = await drive(resumed, mode);
    expect(npm(resumed)).toEqual([]);
    expect(reasons).toEqual([firstReasons[0]]);
    expect(reasons[0]).toContain("`npm test` failed (exited 1)");
    expect(result.gate_blocks).toEqual([{ hook: "stop", check: "npm test", attempt: 1 }]);
  });

  it("a new head, or uncommitted changes, runs the check list again; a dirty tree stores nothing", async () => {
    const m = memoryResults();
    const first = withResults(m.results, { head: "h1" });
    first.sandbox.agent = stopper([]);
    await drive(first, mode);

    const moved = withResults(m.results, { head: "h2" });
    moved.sandbox.agent = stopper([]);
    await drive(moved, mode);
    expect(npm(moved)).toEqual(["npm run typecheck", "npm test"]);
    expect(m.rows.size).toBe(2);

    const dirty = withResults(m.results, { head: "h1", dirty: " M src/a.ts\n" });
    dirty.sandbox.agent = stopper([]);
    await drive(dirty, mode);
    expect(npm(dirty)).toEqual(["npm run typecheck", "npm test"]);
    expect(m.rows.size).toBe(2);
  });
});

describe("Stop check results: a check past its limit", () => {
  it("stores nothing, so the next stop on the same head runs the check again", async () => {
    const m = memoryResults();
    const f = withResults(m.results, { head: "h1" });
    f.sandbox.checks["npm test"] = { exit: 0, out: "", ms: 5_000 };
    const a = await answerer(f, 200);
    expect(await a.answer({ event: "stop" })).toBeNull();
    expect(a.stopTimeout()).toMatchObject({ check: "npm test" });
    expect(m.rows.size).toBe(0);

    const next = withResults(m.results, { head: "h1" });
    next.sandbox.agent = stopper([]);
    await drive(next, "direct");
    expect(npm(next)).toEqual(["npm run typecheck", "npm test"]);
    expect([...m.rows.values()]).toEqual([{ passed: true }]);
  });
});

describe("Stop check results in the store", () => {
  const item = "wi_1" as WorkItemId;
  it("are kept per work item, head and check list; the first result of a key wins and a second write adds nothing", async () => {
    const { store } = await newStore();
    const a = stopCheckResults(store, { id: "run_a" as RunId, work_item_id: item });
    const b = stopCheckResults(store, { id: "run_b" as RunId, work_item_id: item });
    const failed: StopCheckResult = { passed: false, check: "npm test", reason: "the check `npm test` failed" };
    expect(await a.get("h1", "c1")).toBeNull();
    expect(await a.put("h1", "c1", failed)).toBe(true);
    expect(await b.put("h1", "c1", { passed: true })).toBe(false);
    expect(await b.get("h1", "c1")).toEqual(failed);
    expect(await b.put("h1", "c2", { passed: true })).toBe(true);
    expect(await b.get("h1", "c2")).toEqual({ passed: true });
    expect(await b.get("h2", "c1")).toBeNull();
    const other = stopCheckResults(store, { id: "run_c" as RunId, work_item_id: "wi_2" as WorkItemId });
    expect(await other.get("h1", "c1")).toBeNull();
  });
});
