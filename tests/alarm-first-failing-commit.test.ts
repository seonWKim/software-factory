import { describe, expect, it } from "vitest";
import { keptStarts, mainState, startUnknown } from "../src/controller/units/main-checks/rules.js";
import { readMainRuns } from "../src/impl/github/check-summary.js";
import type { MainRun } from "../src/shared/forge.js";

// The alarm keeps each red check's first failing commit and last passing commit in its own detail text (design
// 05-alarms, main_checks), so they outlive the 5 pushes read. The unit feeds the open detail back through `keptStarts`.

const MIN = 60_000;
const T0 = Date.parse("2026-12-12T12:00:00.000Z");
const sha = (n: string) => n.padEnd(12, "0");
const run = (name: string, i: number, failed: string[]): MainRun => ({
  sha: sha(name),
  pushed_at: new Date(T0 + i * MIN).toISOString(),
  state: failed.length ? "failed" : "passed",
  finished_at: new Date(T0 + i * MIN + 1000).toISOString(),
  failed: failed.map((f) => ({ name: f, url: null, timed_out: false })),
});
/** One poll: the pushes read (oldest first in `pushes`) and the open detail from the poll before. */
function poll(pushes: MainRun[], open: string | null) {
  const s = mainState([...pushes].reverse().slice(0, 5), "main", T0 + 10 * 60 * MIN, keptStarts(open));
  if (s.kind !== "alarm") throw new Error("no alarm");
  return s.detail;
}

describe("the alarm keeps each red check's start", () => {
  it("stores both starts in the detail and repeats them in every update", () => {
    const pushes = [run("900d", 0, []), run("bad1", 1, ["test"])];
    const first = poll(pushes, null);
    expect(first).toBe(`test failed; first failing commit: ${sha("bad1")}; last passing commit: ${sha("900d")}`);
    pushes.push(run("bad2", 2, ["test"]));
    expect(poll(pushes, first)).toBe(first);
  });

  it("still names the first failing commit after 6 failing pushes, reading only 5", () => {
    const pushes = [run("900d", 0, []), run("bad1", 1, ["test"])];
    let detail = poll(pushes, null);
    for (let i = 2; i <= 7; i++) {
      pushes.push(run(`bad${i}`, i, ["test"]));
      detail = poll(pushes, detail);
    }
    expect(detail).toBe(`test failed; first failing commit: ${sha("bad1")}; last passing commit: ${sha("900d")}`);
  });

  it("keeps an 'or earlier' start while no passing commit is read", () => {
    const pushes = Array.from({ length: 7 }, (_, i) => run(`bad${i}`, i, ["test"]));
    const detail = poll(pushes.slice(0, 5), null);
    expect(detail).toBe(`test failed; first failing commit: ${sha("bad0")} or earlier; last passing commit: none in the last 5 pushes`);
    expect(poll(pushes, detail)).toBe(detail);
  });

  it("a check that turns red later names its own start; the earlier one keeps its own", () => {
    const pushes = [run("900d", 0, []), run("bad1", 1, ["test"])];
    const first = poll(pushes, null);
    pushes.push(run("bad2", 2, ["test", "lint"]));
    expect(poll(pushes, first)).toBe(
      `test failed; first failing commit: ${sha("bad1")}; last passing commit: ${sha("900d")}; also lint failed; first failing commit: ${sha("bad2")}; last passing commit: ${sha("900d")}`,
    );
  });

  it("checks sharing a start are joined, and the 3-hour text is ignored when parsing", () => {
    const detail = `a, b failed; first failing commit: ${sha("bad1")}; last passing commit: ${sha("900d")}; also no run has finished on main for 3 hours while new commits arrive; the newest is commit x`;
    expect([...keptStarts(detail).keys()]).toEqual(["a", "b"]);
  });

  it("clears when main passes", () => {
    const s = mainState([run("900d", 3, []), run("bad1", 1, ["test"])], "main", T0 + 60 * MIN, keptStarts("x"));
    expect(s.kind).toBe("green");
  });
});

describe("the start is read back once when 5 pushes do not reach it", () => {
  const red = (n: number) => Array.from({ length: n }, (_, i) => run(`bad${i}`, 30 - i, ["test"]));
  const state = (runs: MainRun[], open: string | null = null) => mainState(runs, "main", T0 + 100 * MIN, keptStarts(open));

  it("startUnknown is true for a shallow 'or earlier' only", () => {
    const shallow = state(red(5));
    expect(startUnknown(shallow)).toBe(true);
    expect(startUnknown(state([...red(2), run("900d", 1, [])]))).toBe(false);
    const deep = state(red(20));
    expect(deep.kind === "alarm" && deep.detail).toContain("none in the last 20 pushes");
    expect(startUnknown(deep)).toBe(false);
    expect(startUnknown({ kind: "green" })).toBe(false);
  });

  it("a deeper read with a passing commit names the real start", () => {
    const shallow = state(red(5));
    const detail = shallow.kind === "alarm" ? shallow.detail : "";
    const s = state([...red(8), run("900d", 1, [])], detail);
    expect(s.kind === "alarm" && s.detail).toBe(`test failed; first failing commit: ${sha("bad7")}; last passing commit: ${sha("900d")}`);
  });

  it("the 20-push marker survives a later 5-push poll", () => {
    const deep = state(red(20));
    const detail = deep.kind === "alarm" ? deep.detail : "";
    const later = state(red(5), detail);
    expect(later.kind === "alarm" && later.detail).toBe(detail);
    expect(startUnknown(later)).toBe(false);
  });
});

describe("readMainRuns pushes read", () => {
  function fake(n: number) {
    const activity = Array.from({ length: n }, (_, i) => ({ activity_type: "push", after: sha(`p${i}`), timestamp: new Date(T0 + (n - i) * MIN).toISOString() }));
    const checked: string[] = [];
    const client = {
      lowBudget: () => false,
      request: async (_m: string, path: string) => {
        if (path.includes("/activity")) return activity;
        const m = /commits\/(\w+)\//.exec(path);
        if (path.includes("/check-runs")) {
          checked.push(m![1]!);
          return { total_count: 1, check_runs: [{ id: 1, name: "test", status: "completed", conclusion: "failure", completed_at: new Date(T0).toISOString(), html_url: null, output: {} }] };
        }
        return { statuses: [] };
      },
    };
    return { client: client as unknown as Parameters<typeof readMainRuns>[0], checked };
  }
  it("reads 5 by default and up to 20 with deeper", async () => {
    expect(await readMainRuns(fake(30).client, "/r", "main")).toHaveLength(5);
    expect(await readMainRuns(fake(30).client, "/r", "main", { deeper: true })).toHaveLength(20);
  });
});
