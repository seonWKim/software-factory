// One rerun of failing test files in a merge-check run: the repo.test_selection tests (fake sandbox).

import { describe, expect, it } from "vitest";
import { rerunRun, type Selecting } from "./helpers/merge-check-rerun.js";

describe("merge check run: one rerun of the failing test files (fake sandbox)", () => {
  // Test tiers (design 04-pre-push-gates, 2026-12-05): the merge check narrows the test command to the tests the
  // merged result's diff from the base reaches, plus the always-run list; other checks run whole.
  describe("with repo.test_selection", () => {
    const GRAPH = 'tests/x.test.ts\0import { x } from "../src/a/x.js";\n';
    const selecting = (changed: string[]): Selecting => ({ config: { hubs: [], always: ["tests/architecture/"], full: ["package.json"] }, changed, graph: GRAPH });

    it("runs the test command on the tests the merged diff reaches plus the always-run list, reading the diff after the merge, and records the selection", async () => {
      const r = await rerunRun({}, { selection: selecting(["src/a/x.ts"]) });
      expect(r.commands).toEqual(["npm ci", "npm test -- tests/x.test.ts tests/architecture/", "npm run lint"]);
      const merge = r.gitCalls.findIndex((g) => g.startsWith("merge "));
      const diff = r.gitCalls.findIndex((g) => g.startsWith("diff --name-only -z --no-renames ") && g.endsWith("...HEAD"));
      expect(diff).toBeGreaterThan(merge);
      expect(r.data).toMatchObject({ result: "green", test_selection: { full: false, files: ["tests/x.test.ts", "tests/architecture/"] } });
    });

    it("a merged result that changes a file on the full list runs the test command whole", async () => {
      const r = await rerunRun({}, { selection: selecting(["src/a/x.ts", "package.json"]) });
      expect(r.commands).toEqual(["npm ci", "npm test", "npm run lint"]);
      expect(r.data).toMatchObject({ result: "green", test_selection: { full: true, reason: expect.stringContaining("package.json") } });
    });
  });
});
