import { describe, expect, it } from "vitest";
import { triageSpec } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";

// Triage closes a spec whose paths are all in a configured context folder (design 04-triage, 2026-12-16).

const contexts = [{ name: "brain", path: "/x/brain", enabled: true }];

async function triaged(spec: Partial<typeof triageSpec>, withContexts = true) {
  const f = await pipeline({ ...(withContexts ? { config: { contexts } } : {}) });
  f.runner.script.triage = () => ({ output: { ...triageSpec, ...spec } });
  const it0 = await f.submit();
  await f.w1.tick();
  await f.controller.tickRuns();
  return { f, after: await f.item(it0), runs: await f.store.listRuns(it0.id) };
}

const inBrain = { allowed_paths: ["brain/a/"], files_to_change: ["brain/a/plan.md"] };

describe("triage and context folders", () => {
  it("closes a spec whose paths are all in a context folder, with no implement run", async () => {
    const { f, after, runs } = await triaged(inBrain);
    expect(after).toMatchObject({ stage: "CLOSED", close_reason: "brain_folder_readonly", blocked_on: "none" });
    expect(runs.some((r) => r.kind === "implement")).toBe(false);
    const comment = f.source.comments.filter((c) => c.marker.startsWith("<!-- factory:spec:")).at(-1)!.body;
    expect(comment).toContain("Needs owner by hand");
    expect(comment).toContain("`brain`");
    expect(comment).toContain(triageSpec.problem);
  });

  it("does not close a spec with one path outside every context folder", async () => {
    const { after } = await triaged({ allowed_paths: ["brain/a/", "src/"], files_to_change: ["brain/a/plan.md"] });
    expect(after.close_reason).not.toBe("brain_folder_readonly");
    expect(after.stage).not.toBe("CLOSED");
  });

  it("does nothing without contexts configured", async () => {
    const { after } = await triaged(inBrain, false);
    expect(after.close_reason).not.toBe("brain_folder_readonly");
    expect(after.stage).not.toBe("CLOSED");
  });
});
