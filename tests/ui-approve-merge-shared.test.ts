import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("one shared module for the store-only checks", () => {
  const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
  const PATHS = [
    "src/controller/units/commands/commands.unit.ts",
    "src/controller/units/local-merge/local-merge.unit.ts",
    "src/controller/units/pr-events/pr-events.unit.ts",
    "src/controller/units/transitions/transitions.unit.ts",
    "src/ui/commands.ts",
  ];
  // Each check's own words: the split's +paths, the split being filed, the decision answers' parser, the note scan, the
  // floor and Rule of Two approvals, the merge gates. They live in src/core/request-transition.ts only.
  const WORDS = [
    "does not apply to a split spec", "queued this split's phases for filing", "the note was blocked by the leak scanner", "the floor block has no recorded tier",
    "the Rule of Two block has no held run", "is not waiting for a merge (${at})", "no reviewed head is recorded", "merge the PR instead", "dependencyHoldRefusal(",
  ];

  it("the request path and the controller path import the checks from core; no copy is left in the units or the UI", () => {
    const core = read("src/core/request-transition.ts");
    for (const w of WORDS) {
      expect({ w, in_core: core.includes(w) }).toEqual({ w, in_core: true });
      for (const p of PATHS) expect({ p, w, copy: read(p).includes(w) }).toEqual({ p, w, copy: false });
    }
    // The decision answers are parsed inside the approve gate only: the callers hand it the parser, never call it.
    for (const p of PATHS) expect({ p, calls: read(p).includes("splitAnswers(") }).toEqual({ p, calls: false });
  });
});
