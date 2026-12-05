import { describe, expect, it } from "vitest";
import { fewOrdinaryPaths, MAX_ORDINARY_GRANT, testPathsOnly } from "../src/core/auto-grant.js";
import { AUTO_GRANT, autoGrants } from "../src/controller/units/run-results/auto-grant.js";
import { GATE_PATHS } from "../src/core/improver.js";
import { DEFAULT_TEST_GLOBS, MANY, TESTS } from "./helpers/auto-grant-fixture.js";

describe("testPathsOnly", () => {
  it("is true when every path matches a test glob and none is on the gate list, CLAUDE.md or AGENTS.md", () => {
    expect(testPathsOnly(TESTS, DEFAULT_TEST_GLOBS)).toBe(true);
    expect(testPathsOnly(["src/ui/thread.test.tsx"], DEFAULT_TEST_GLOBS)).toBe(true);
    expect(testPathsOnly(["src/ui/thread.tsx", ...TESTS], DEFAULT_TEST_GLOBS)).toBe(false);
    expect(testPathsOnly([], DEFAULT_TEST_GLOBS)).toBe(false);
    for (const p of ["tests/architecture/settings-monotonic.test.ts", "prompts/review.test.md", "tests/CLAUDE.md", "tests/AGENTS.md", "CLAUDE.md", "AGENTS.md"]) {
      expect(testPathsOnly([p], [...DEFAULT_TEST_GLOBS, "*.md"]), p).toBe(false);
    }
    expect(testPathsOnly(TESTS, ["**/*.test.ts"])).toBe(false);
  });

  it("leaves GATE_PATHS as it was: CLAUDE.md and AGENTS.md are refused by this check only", () => {
    expect(GATE_PATHS).not.toContain("CLAUDE.md");
    expect(GATE_PATHS).not.toContain("AGENTS.md");
  });

  it("counts only the retries marked as automatic grants", () => {
    const rows = [
      { reason: "retry_requested", detail: { [AUTO_GRANT]: true } },
      { reason: "retry_requested", detail: null },
      { reason: "agent_needs_human", detail: { [AUTO_GRANT]: true } },
    ];
    expect(autoGrants(rows)).toEqual([rows[0]]);
  });
});

describe("fewOrdinaryPaths", () => {
  it("is true for 1 to MAX_ORDINARY_GRANT files with no folder, glob, gate-list path, CLAUDE.md or AGENTS.md", () => {
    expect(fewOrdinaryPaths(["web/src/i18n/en/shell.ts"])).toBe(true);
    expect(fewOrdinaryPaths(MANY.slice(0, MAX_ORDINARY_GRANT))).toBe(true);
    expect(fewOrdinaryPaths(MANY)).toBe(false);
    expect(fewOrdinaryPaths([])).toBe(false);
    for (const p of ["src/ui/", "src/**/x.ts", "prompts/implement.md", "src/shared/policy.ts", "factory.config.json", "CLAUDE.md", "web/AGENTS.md"]) {
      expect(fewOrdinaryPaths([p]), p).toBe(false);
    }
  });
});
