import { describe, expect, it } from "vitest";
import type { WorkItemPatch } from "../src/shared/types.js";
import { harness } from "./helpers/screenshot-fakes.js";

// Screenshots of changed pages before merge (design 04-screenshots): the trigger after a passing review.

describe("the trigger after a review", () => {
  it("a passing review of a change under a repo.ui_check path queues one screenshot run, keyed on the item and the review", async () => {
    const h = await harness();
    const it1 = await h.inReview();
    const rev = await h.review(it1, "pass");
    const shots = await h.runs(it1, "screenshot");
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({ status: "queued", idempotency_key: `${it1.id}:screenshot:${rev.id}`, input: { review_run_id: rev.id } });
    // Applying the same review again queues nothing more.
    await h.controller.tickRuns();
    expect(await h.runs(it1, "screenshot")).toHaveLength(1);
  });

  it("a bug verdict, a spec finding, a change outside the UI paths, no pr_files or no repo.ui_check queues none", async () => {
    const cases: [string, Parameters<typeof harness>[0], WorkItemPatch, "pass" | "bug", unknown[]][] = [
      ["bug", {}, {}, "bug", [{ kind: "code", text: "x" }]],
      ["spec finding", {}, {}, "pass", [{ kind: "spec", text: "needs a file" }]],
      ["outside", {}, { pr_files: ["src/shared/policy.ts", "docs/design.md"] }, "pass", []],
      ["no pr_files", {}, { pr_files: null }, "pass", []],
      ["no ui_check", { ui_check: null }, {}, "pass", []],
    ];
    for (const [name, opts, patch, verdict, findings] of cases) {
      const h = await harness(opts);
      const it1 = await h.inReview(patch);
      await h.review(it1, verdict, findings);
      expect(await h.runs(it1, "screenshot"), name).toEqual([]);
    }
  });

  it("the paths are repo.ui_check's", async () => {
    const h = await harness({ ui_check: { command: ["x"], paths: ["app/"] } });
    const it1 = await h.inReview({ pr_files: ["app/page.tsx"] });
    await h.review(it1, "pass");
    expect(await h.runs(it1, "screenshot")).toHaveLength(1);
  });
});
