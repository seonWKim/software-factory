import { describe, expect, it } from "vitest";
import {
  IMPLEMENT_KINDS, TAKEOVER_OUTCOME, effectiveTier, failureClass, floorTier, isCovered, pathsOverlap, retryDelayMs, retryKey, runKey,
  sameStep, takenOver, workItemIdFromBranch, SETUP_MISSING, retryClears,
} from "../src/core/policy.js";
import { harnessCredential } from "../src/impl/runner/claude-code-runner.js";
import { thrownFailure } from "../src/worker/support.js";
import { MemorySecretStore } from "./helpers/fakes/secrets.js";
import { parseTriage } from "../src/core/outputs.js";
import { PROVIDER_SETUP } from "../src/interfaces/agent-runner.js";
import type { WorkItemId } from "../src/core/types.js";
import { triageSpec } from "./helpers/fakes/config.js";

describe("policy", () => {
  const floors = [{ prefix: "prompts/", tier: 3 as const }, { prefix: "src/impl/broker/", tier: 4 as const }];

  it("floor tier applies when a path is inside a floor or contains one", () => {
    expect(floorTier(["prompts/triage.md"], floors)).toBe(3);
    expect(floorTier(["src/"], floors)).toBe(4);
    expect(floorTier(["docs/"], floors)).toBeNull();
  });

  it("effective tier is the max and never below the previous", () => {
    expect(effectiveTier(1, 3, null)).toBe(3);
    expect(effectiveTier(2, null, 4)).toBe(4);
  });

  it("run keys differ per loop and restart", () => {
    const base = { id: "wi_1" as WorkItemId, loop_count: 0, restart_count: 0 };
    expect(runKey(base, "implement")).not.toBe(runKey({ ...base, loop_count: 1 }, "implement"));
    expect(runKey(base, "implement")).not.toBe(runKey({ ...base, restart_count: 1 }, "implement"));
  });

  it("retry backoff is base × 2^(attempt−1), capped at max", () => {
    expect(retryDelayMs(1, 60_000, 1_800_000)).toBe(60_000);
    expect(retryDelayMs(2, 60_000, 1_800_000)).toBe(120_000);
    expect(retryDelayMs(5, 60_000, 1_800_000)).toBe(960_000);
    expect(retryDelayMs(6, 60_000, 1_800_000)).toBe(1_800_000);
    expect(retryDelayMs(10_000, 60_000, 1_800_000)).toBe(1_800_000);
  });

  it("retry keys are unique per retry and stay in the step of the run they retry", () => {
    const first = runKey({ id: "wi_1" as WorkItemId, loop_count: 2, restart_count: 0 }, "implement");
    const a1 = retryKey(first);
    const a2 = retryKey(a1);
    expect(a1).toBe(`${first}:a1`);
    expect(a2).toBe(`${first}:a2`);
    expect(retryKey(first)).toBe(a1); // deterministic: applying the same run twice asks for the same key
    expect(sameStep(first, a2)).toBe(true);
    expect(sameStep(first, runKey({ id: "wi_1" as WorkItemId, loop_count: 2, restart_count: 1 }, "implement"))).toBe(false);
  });

  it("classifies failures: rate limit, infra, task", () => {
    const failed = (error_code: string, infra: boolean) => ({ status: "failed" as const, error_code, detail: "", infra });
    expect(failureClass(failed("rate_limited", false))).toBe("rate_limited");
    expect(failureClass(failed("lease_lost", true))).toBe("infra");
    expect(failureClass(failed("agent_timed_out", true))).toBe("infra");
    expect(failureClass(failed("invalid_output", false))).toBe("task");
    expect(failureClass(failed("no_commits", false))).toBe("task");
    expect(failureClass(null)).toBe("task");
    // A provider's quota, key or model error is the task's own failure, never a rate limit (no claim pause).
    expect(failureClass(failed(PROVIDER_SETUP, false))).toBe("task");
  });

  // Bug: a missing model credential is an "exception" (infra), so the run is retried, counted toward max_restart and
  // the repeated-failure rule, and Health lists it as an unexpected worker error.
  it("classifies a missing model credential as setup_missing, apart from task and infra", async () => {
    const thrown = await harnessCredential(new MemorySecretStore({})).then(() => null, (err: unknown) => err);
    const f = thrownFailure(thrown);
    expect(f).toMatchObject({ code: SETUP_MISSING, infra: false });
    expect(f.detail).toContain("CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY");
    expect(thrownFailure(new Error("boom")).code).toBe("exception");
    const outcome = { status: "failed" as const, error_code: SETUP_MISSING, detail: f.detail, infra: true };
    expect(failureClass(outcome)).toBe("setup_missing");
    // A retry cannot succeed until the credential exists: Retry is not the clearing action for it.
    expect(retryClears(outcome)).toBe(false);
  });

  it("maps factory branches back to work items", () => {
    expect(workItemIdFromBranch("factory/wi_1", "factory/")).toBe("wi_1");
    expect(workItemIdFromBranch("feature/x", "factory/")).toBeNull();
  });

  it("rejects unsafe allowed_paths from triage", () => {
    expect(parseTriage({ ...triageSpec, allowed_paths: ["../etc"] }).ok).toBe(false);
    expect(parseTriage({ ...triageSpec, allowed_paths: ["/abs"] }).ok).toBe(false);
    expect(parseTriage(triageSpec).ok).toBe(true);
  });

  it("accepts files_to_change that allowed_paths covers exactly or by a directory prefix", () => {
    const spec = { ...triageSpec, allowed_paths: ["src/core/outputs.ts", "tests/"] };
    expect(parseTriage({ ...spec, files_to_change: ["src/core/outputs.ts", "tests/"] }).ok).toBe(true);
    expect(parseTriage({ ...spec, files_to_change: ["tests/policy.test.ts"] }).ok).toBe(true);
  });

  it("rejects files_to_change that allowed_paths does not cover, naming each path", () => {
    const spec = { ...triageSpec, allowed_paths: ["src/core/outputs.ts", "tests/"] };
    const r = parseTriage({ ...spec, files_to_change: ["src/core/outputs.ts", "docs/design.md", "src/core/controller.ts"] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("docs/design.md");
    expect(r.error).toContain("src/core/controller.ts");
    expect(r.error).not.toContain("src/core/outputs.ts");
    // A prefix without a trailing slash covers only itself.
    const noSlash = parseTriage({ ...triageSpec, allowed_paths: ["src/core"], files_to_change: ["src/core/outputs.ts"] });
    expect(noSlash.ok).toBe(false);
    // Plain string prefix of a sibling directory does not count.
    const sibling = parseTriage({ ...triageSpec, allowed_paths: ["tests/"], files_to_change: ["tests2/x.ts"] });
    expect(sibling.ok).toBe(false);
  });

  it("rejects missing or non-array files_to_change", () => {
    const { files_to_change: _omit, ...without } = triageSpec;
    expect(parseTriage(without).ok).toBe(false);
    expect(parseTriage({ ...triageSpec, files_to_change: "tests/" }).ok).toBe(false);
  });

  it("rejects an empty files_to_change entry", () => {
    expect(parseTriage({ ...triageSpec, allowed_paths: ["tests/"], files_to_change: [""] }).ok).toBe(false);
  });

  it("rejects an absolute files_to_change entry", () => {
    expect(parseTriage({ ...triageSpec, allowed_paths: ["tests/"], files_to_change: ["/tests/a.ts"] }).ok).toBe(false);
  });

  it("rejects a files_to_change entry with a .. segment", () => {
    expect(parseTriage({ ...triageSpec, allowed_paths: ["tests/"], files_to_change: ["tests/../src/x.ts"] }).ok).toBe(false);
  });

  it("a triage decision keeps its default and flag; a plain or unflagged one is owner-only, and a stored answer parses the same", () => {
    const r = parseTriage({
      ...triageSpec,
      decisions: [{ text: "Warn?", default: "No", owner_only: false }, { text: "Drop it?", default: "Yes" }, "Rename it?"],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.decision_items).toEqual([
      { text: "Warn?", default: "No", owner_only: false },
      { text: "Drop it?", default: "Yes", owner_only: true },
      { text: "Rename it?", default: null, owner_only: true },
    ]);
    expect(r.value.decisions).toEqual(["Warn? Proposed default: No.", "Drop it? Proposed default: Yes. (owner only)", "Rename it?"]);
    const again = parseTriage(r.value);
    expect(again.ok && again.value.decision_items).toEqual(r.value.decision_items);
  });
});

describe("takenOver", () => {
  it("is true only for a cancelled run with the takeover outcome; other cancelled or failed runs keep their counting", () => {
    expect(takenOver({ status: "cancelled", outcome: TAKEOVER_OUTCOME })).toBe(true);
    expect(takenOver({ status: "cancelled", outcome: null })).toBe(false);
    expect(failureClass(null)).toBe("task"); // a plain cancel still counts as a task failure
    expect(takenOver({ status: "failed", outcome: TAKEOVER_OUTCOME })).toBe(false);
    expect(takenOver({ status: "cancelled", outcome: { status: "failed", error_code: "agent_failed", detail: "", infra: false } })).toBe(false);
  });
});

describe("implement-type runs", () => {
  it("implement-type kinds are implement (also a review fix) and update; triage and review are not", () => {
    expect([...IMPLEMENT_KINDS].sort()).toEqual(["implement", "update"]);
  });
});

