import { describe, expect, it } from "vitest";
import { keptGrants } from "../src/controller/units/run-results/auto-grant.js";
import { renderSpec } from "../src/shared/spec-comment.js";
import type { SourceEvent } from "../src/shared/source-adapter.js";
import type { TriageOutput } from "../src/shared/outputs.js";
import { alice, triageSpec } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// A re-triage keeps the paths granted earlier on the item (design 04-triage, 2026-12-13). Fakes only: sandbox, broker,
// runner, source and auth; the SQLite store and controller are real.

/**
 * An item granted `granted` with `/paths` while it runs, whose implementer then returns a spec conflict; `second` is
 * the triage answer of that revision (tier 3, so its spec waits and has a comment).
 */
async function retriaged(granted: readonly string[], second: Partial<typeof triageSpec> = {}) {
  const f = await pipeline({ implement: () => ({ output: { summary: "", next_steps: "", spec_conflict: "criterion 1 needs another file" } }) });
  const it0 = await f.submit();
  await requestThenTick(f.store, f.clock, () => f.w1.tick()); // triage
  await f.controller.tickRuns(); // spec auto-approved: implement queued
  if (granted.length > 0) {
    const grant: SourceEvent = { kind: "paths_requested", source: it0.source, comment_id: "901", requester: alice, note: granted.map((p) => `+${p}`).join(" ") };
    f.source.queue.push(grant);
    await f.controller.tickIntake();
    expect((await f.item(it0)).allowed_paths).toEqual([".github/workflows/", ...granted]);
  }
  f.runner.script.triage = () => ({ output: { ...triageSpec, tier: 3, ...second } });
  await f.step();
  const after = await f.item(it0);
  expect(after).toMatchObject({ stage: "READY", blocked_reason: "spec_pending", revision_count: 1 });
  const comment = f.source.comments.filter((c) => c.marker.startsWith("<!-- factory:spec:")).at(-1)!.body;
  return { after, comment };
}

describe("a re-triage and the paths granted before it", () => {
  it("keeps a granted path the new spec leaves out, and names it on one line under Files", async () => {
    const { after, comment } = await retriaged(["tests/x.test.ts", "src/y.ts"]);
    expect(after.allowed_paths).toEqual([".github/workflows/", "tests/x.test.ts", "src/y.ts"]);
    const files = comment.slice(comment.indexOf("### Files"), comment.indexOf("### Risk"));
    expect(files.split("\n")).toContain("Kept from the owner's grants: `tests/x.test.ts`, `src/y.ts`");
  });

  it("does not add a granted path the new spec covers, by the path itself or its folder", async () => {
    const { after, comment } = await retriaged(["tests/x.test.ts", "src/y.ts"], { allowed_paths: [".github/workflows/", "tests/x.test.ts", "src/"] });
    expect(after.allowed_paths).toEqual([".github/workflows/", "tests/x.test.ts", "src/"]);
    expect(comment).not.toContain("Kept from the owner's grants");
  });

  it("an item with no grant gets the new spec's paths as they are", async () => {
    const { after, comment } = await retriaged([]);
    expect(after.allowed_paths).toEqual([".github/workflows/"]);
    expect(comment).not.toContain("Kept from the owner's grants");
  });

  it("computes the tier floor on the merged list: a kept path under a floor raises the tier", async () => {
    // The test config's floor: src/impl/broker/ is tier 4.
    const { after, comment } = await retriaged(["src/impl/broker/x.ts"]);
    expect(after.tier).toBe(4);
    expect(comment).toContain("Tier raised from 3 to 4 because a path is under a floor");
  });
});

describe("keptGrants", () => {
  it("takes every stored grant whatever its reason, in order, each path once, and skips a change with no readable list", () => {
    const changes = [
      { detail: { added_paths: JSON.stringify(["tests/b.test.ts", "src/a.ts"]) } },
      { detail: null },
      { detail: { added_paths: "not json" } },
      { detail: { auto_grant: true, added_paths: JSON.stringify(["src/a.ts", "tests/c.test.ts"]) } },
    ];
    expect(keptGrants(changes, ["src/z.ts"])).toEqual(["tests/b.test.ts", "src/a.ts", "tests/c.test.ts"]);
  });
});

describe("renderSpec", () => {
  it("with no kept path renders the same comment as before", () => {
    const spec = triageSpec as TriageOutput;
    expect(renderSpec(spec, 2, { kept: [] })).toBe(renderSpec(spec, 2));
    expect(renderSpec(spec, 2)).not.toContain("Kept from");
  });
});
