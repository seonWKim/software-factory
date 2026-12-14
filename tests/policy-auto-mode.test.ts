import { describe, expect, it } from "vitest";
import { autoApproveRefusal, autoMergeRefusal } from "../src/shared/policy.js";
import { GATE_PATHS, gatePathTouched } from "../src/core/improver.js";
import { PROTECTED_PATHS, protectedCategory } from "../src/core/standing.js";
import { DROP_BACK_BAD, DROP_BACK_SAMPLE, TIER_RULE_MAX_BAD, TIER_RULE_SAMPLE } from "../src/shared/merge-stats.js";

describe("auto mode rules (design 03-risk)", () => {
  const free = { default: "yes", owner_only: false };

  it("approves a spec below tier 4 whose decisions all have a default and none is owner-only", () => {
    expect(autoApproveRefusal({ tier: 3, decisions: [], gate_path: null })).toBeNull();
    expect(autoApproveRefusal({ tier: 1, decisions: [free, free], gate_path: null })).toBeNull();
  });

  it("leaves tier 4 and up, the gate list, an owner-only decision and one with no default for /approve", () => {
    expect(autoApproveRefusal({ tier: 4, decisions: [], gate_path: null })).toContain("tier 4");
    expect(autoApproveRefusal({ tier: 5, decisions: [], gate_path: null })).toContain("tier 5");
    expect(autoApproveRefusal({ tier: 2, decisions: [], gate_path: "prompts/" })).toContain("gate list");
    expect(autoApproveRefusal({ tier: 2, decisions: [free, { default: "yes", owner_only: true }], gate_path: null })).toContain("owner");
    expect(autoApproveRefusal({ tier: 2, decisions: [{ default: null, owner_only: false }], gate_path: null })).toContain("owner");
  });

  it("merges only a complete local change below tier 4, off the gate list, at or under the setting's tier", () => {
    const ok = { tier: 2 as const, max_tier: 3, incomplete: false, gate_paths: [] as string[], local: true, rule: "met" as const, dropped_back: false };
    expect(autoMergeRefusal(ok)).toBeNull();
    expect(autoMergeRefusal({ ...ok, local: false })).toContain("local");
    expect(autoMergeRefusal({ ...ok, tier: 4, max_tier: 9 })).toContain("tier 4");
    expect(autoMergeRefusal({ ...ok, gate_paths: ["src/shared/policy.ts", "prompts/x.md"] })).toBe("it touches the gate list (`src/shared/policy.ts`, `prompts/x.md`)");
    expect(autoMergeRefusal({ ...ok, incomplete: true })).toContain("incomplete");
    expect(autoMergeRefusal({ ...ok, max_tier: 1 })).toContain("auto_merge_max_tier (1)");
    expect(autoMergeRefusal({ ...ok, max_tier: 0 })).toContain("auto_merge_max_tier (0)");
  });

  it("under the setting, refuses a tier whose rule fails or that dropped back, naming the tier and the rule", () => {
    const ok = { tier: 2 as const, max_tier: 3, incomplete: false, gate_paths: [] as string[], local: true, rule: "met" as const, dropped_back: false };
    expect(autoMergeRefusal({ ...ok, rule: "not_met" })).toBe(
      "tier 2 does not meet the auto-merge rule: it has more than 1 reverted or fixed-forward merge, or a critical verdict, in its last 50",
    );
    expect(autoMergeRefusal({ ...ok, rule: "too_few" })).toBe("tier 2 does not meet the auto-merge rule: it has fewer than 50 merges");
    expect(autoMergeRefusal({ ...ok, tier: 3, dropped_back: true })).toBe(
      "tier 3 dropped back: 2 or more of its last 20 merges were reverted or fixed forward",
    );
    // The refusal's numbers are the rule's and the drop-back's own (policy.ts cannot import them: an import cycle).
    expect([TIER_RULE_SAMPLE, TIER_RULE_MAX_BAD, DROP_BACK_SAMPLE, DROP_BACK_BAD]).toEqual([50, 1, 20, 2]);
    // The setting is checked first: a tier above it is refused for the setting, whatever its record.
    expect(autoMergeRefusal({ ...ok, max_tier: 1, rule: "not_met" })).toContain("auto_merge_max_tier (1)");
  });

  it("the gate list is one list: the merge check's paths, every standing-rule protected path, the identity and tool folders", () => {
    expect(GATE_PATHS).toEqual(expect.arrayContaining([...Object.values(PROTECTED_PATHS).flat(), "src/identity/", "src/worker/tools/", "src/shared/tools/"]));
    expect(new Set(GATE_PATHS).size).toBe(GATE_PATHS.length);
  });

  it("guard code is on the gate list and protected: identity, the G1 check and passport wrapper, outbound's scan, the default broker", () => {
    for (const file of [
      "src/identity/passport/restrictions.ts", // passport tokens and restrictions
      "src/compose.ts", // G1 toolchain check, PassportToolBroker around every broker
      "src/outbound/outbound.ts", // G5 scan and passport authorize before each delivery
      "src/impl/broker/passport-broker.ts",
      "src/impl/github/github-tool-broker.ts", // the default ToolBroker
      "src/impl/github/broker.plugin.ts",
    ]) {
      expect(gatePathTouched([file]), file).toBe(file);
      expect(protectedCategory([file], []), file).not.toBeNull();
    }
  });

  it("all of outbound and identity touch the gate list and are protected (owner decision 2026-12-05)", () => {
    expect(PROTECTED_PATHS.gates).toContain("src/outbound/");
    expect(PROTECTED_PATHS.permissions).toContain("src/identity/");
    for (const file of [
      "src/outbound/handlers/aggregate/aggregate.handler.ts",
      "src/outbound/targets/local-git.ts",
      "src/outbound/settings/outbound-batching.setting.ts",
      "src/identity/passport/restrictions.ts",
    ]) {
      expect(gatePathTouched([file]), file).toBe(file);
      expect(protectedCategory([file], []), file).not.toBeNull();
    }
    expect(protectedCategory(["src/outbound/handlers/aggregate/aggregate.handler.ts"], [])).toBe("gates");
    expect(protectedCategory(["src/identity/passport/restrictions.ts"], [])).toBe("permissions");
  });

  it("an allowed path or changed file touches the gate list when it is on it, under it, or a folder holding it", () => {
    expect(gatePathTouched(["docs/x.md", "src/shared/policy.ts"])).toBe("src/shared/policy.ts");
    expect(gatePathTouched(["src/impl/auth/link-code.ts"])).toBe("src/impl/auth/link-code.ts");
    expect(gatePathTouched(["src/worker/tools/"])).toBe("src/worker/tools/");
    expect(gatePathTouched(["src/"])).toBe("src/");
    expect(gatePathTouched(["./prompts/triage.md"])).toBe("./prompts/triage.md");
    expect(gatePathTouched(["tests/architecture/known-violations/unit-purity.json"])).toBe("tests/architecture/known-violations/unit-purity.json");
    expect(gatePathTouched(["tests/"])).toBe("tests/");
    expect(gatePathTouched(["docs/", "src/core/worker.ts", "tests/policy.test.ts", "tests/helpers/"])).toBeNull();
  });
});
