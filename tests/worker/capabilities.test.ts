import { describe, expect, it, vi } from "vitest";
import { capabilitiesOf, meets, requiresOf } from "../../src/worker/capabilities.js";
import { claimableKinds } from "../../src/core/worker-deps.js";
import type { RunKind } from "../../src/shared/types.js";

const caps = (kinds: RunKind[]) => capabilitiesOf({ kinds, sandbox: "noop", models: ["anthropic"], tools: ["git"] });

describe("worker capabilities", () => {
  it("builds key=value strings from the values passed in", () => {
    expect(caps(["implement"])).toEqual(["kind=implement", "sandbox=noop", "model=anthropic", "tool=git"]);
  });

  it("requiresOf names at least the run's kind", () => {
    expect(requiresOf({ kind: "implement" })).toContain("kind=implement");
  });

  it("matches when every required string is offered, not when one is missing", () => {
    expect(meets(requiresOf({ kind: "implement" }), caps(["triage", "implement"]))).toBe(true);
    expect(meets(requiresOf({ kind: "review" }), caps(["triage", "implement"]))).toBe(false);
    expect(meets(["kind=implement", "tool=browser"], caps(["implement"]))).toBe(false);
    expect(meets([], [])).toBe(true);
  });

  it("a worker with no model credential does not offer an agent kind, as claimableKinds says", async () => {
    const d = {
      id: "w1",
      store: { pauseClaims: vi.fn(async () => ({ extended: false, started: true, resume_at: 0 })) },
      log: { warn: vi.fn(), info: vi.fn() },
      modelCredential: async () => false,
    };
    const kinds = await claimableKinds(d as never, ["implement", "merge-check"] as RunKind[]);
    expect(kinds).not.toContain("implement");
    const offered = caps(kinds);
    expect(offered).not.toContain("kind=implement");
    expect(meets(requiresOf({ kind: "implement" }), offered)).toBe(false);
    expect(offered).toContain("kind=merge-check");
  });
});
