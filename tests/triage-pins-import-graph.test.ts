import { describe, expect, it } from "vitest";
import { pinTests } from "../src/worker/triage-pins.js";
import { triageSpec } from "./helpers/fakes/config.js";
import { pinned } from "./helpers/triage-pins-fixture.js";

// Tests that pin a change beyond its quoted text (design 04-triage, 2026-11-30): the base tests that import a changed
// module. The list rules are in triage-pins-list-rule.test.ts, the replay of wi_1ebdcede in triage-pins-replay.test.ts.

describe("the import and list pin rules", () => {
  it("pins a test that imports a changed module, by any extension or depth, and not one that imports a module with a longer name", async () => {
    const out = await pinned({
      "src/core/label.ts": "export const label = 1;\n",
      "tests/label.test.ts": 'import { label } from "../src/core/label.js";\n',
      "tests/helpers/label-fake.ts": "import { label } from '../../src/core/label';\n",
      "tests/label-view.test.ts": 'import { view } from "../src/core/label-view.js";\n',
    }, ["src/core/label.ts"]);
    expect(out).toEqual(expect.arrayContaining(["tests/label.test.ts", "tests/helpers/label-fake.ts"]));
    expect(out).not.toContain("tests/label-view.test.ts");
  });

  it("reads no module from a non-source path or a test file in files_to_change", async () => {
    const calls: string[][] = [];
    const answer = { ...triageSpec, files_to_change: ["docs/design/04-triage.md", "tests/x.test.ts"] };
    const out = await pinTests(answer, async (args) => { calls.push(args); return { exit_code: 1, stdout: "" }; });
    expect(out).toBe(answer);
    expect(calls).toEqual([]);
  });
});
