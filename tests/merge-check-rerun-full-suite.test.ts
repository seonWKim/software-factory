// One rerun of failing test files in a merge-check run: the full-suite run tests (fake sandbox).

import { describe, expect, it } from "vitest";
import { rerunRun } from "./helpers/merge-check-rerun.js";

describe("merge check run: one rerun of the failing test files (fake sandbox)", () => {
  // The batched full suite on main (design 03-risk) is a merge-check run with `full_suite`: no branch merged, the pinned
  // tip checked out, the test command whole whatever the selection, the UI check as the controller decided, and a
  // failing UI check not run again on the base (the tip is the base).
  describe("a full-suite run", () => {
    const TIP = "c".repeat(40);

    it("merges nothing, checks out its tip and runs the test command whole though the diff would narrow it", async () => {
      const r = await rerunRun({}, { full: { tip: TIP, ui: false }, selection: { config: { hubs: [], always: ["tests/architecture/"], full: [] }, changed: ["src/a/x.ts"], graph: "" } });
      expect(r.gitCalls.some((g) => g.startsWith("merge "))).toBe(false);
      expect(r.gitCalls).toContain(`-c core.hooksPath=/dev/null checkout --quiet --detach ${TIP}`);
      expect(r.commands).toEqual(["npm ci", "npm test", "npm run lint"]);
      expect(r.data).toMatchObject({ result: "green" });
      expect(r.data).not.toHaveProperty("test_selection");
    });

    it("runs the UI check only when its input says so, and a failing one is red without a run on the base", async () => {
      expect((await rerunRun({}, { ui: true, full: { tip: TIP, ui: false } })).commands).toEqual(["npm ci", "npm test", "npm run lint"]);
      const red = await rerunRun({ "npm run check:responsive": [{ exit: 1, out: "broken" }] }, { ui: true, full: { tip: TIP, ui: true } });
      expect(red.commands).toEqual(["npm ci", "npm test", "npm run lint", "npm run check:responsive"]);
      expect(red.outcome).toMatchObject({ data: { result: "red", why: "checks", command: "npm run check:responsive" } });
    });

    it("a tip that is not a full commit sha fails the run before any git call reaches it", async () => {
      const r = await rerunRun({}, { full: { tip: "--upload-pack=x", ui: false } });
      expect(r.outcome).toMatchObject({ status: "failed", error_code: "invalid_input" });
      expect(r.commands).toEqual([]);
    });
  });
});
