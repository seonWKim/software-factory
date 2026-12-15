import { describe, expect, it } from "vitest";
import * as checks from "../src/core/checks.js";
import { GATE_PATHS } from "../src/core/improver.js";
import { PrePushSelection } from "../src/core/pre-push-selection.js";
import { PROTECTED_PATHS } from "../src/core/standing.js";

const FILE = "src/core/pre-push-selection.ts";

describe("PrePushSelection file", () => {
  it("is no longer exported by checks.ts, which keeps selectedChecks", () => {
    expect("PrePushSelection" in checks).toBe(false);
    expect(typeof checks.selectedChecks).toBe("function");
  });

  it("is on both gate lists", () => {
    expect(GATE_PATHS).toContain(FILE);
    expect(PROTECTED_PATHS.gates).toContain(FILE);
  });

  it("records no selection when new", () => {
    expect(new PrePushSelection({ test_command: ["npm", "test"] }, () => {}).record()).toBeNull();
  });
});
