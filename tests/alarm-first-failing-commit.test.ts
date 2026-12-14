import { describe, expect, it } from "vitest";
import { keptStarts, mainState } from "../src/controller/units/main-checks/rules.js";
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
