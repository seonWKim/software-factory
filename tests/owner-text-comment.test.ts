// @vitest-environment jsdom
// The merge-check repeated-failure comment (issue #810). Setup: owner-text-fixtures.ts.
import { describe, expect, it } from "vitest";
import { REPEATED_MERGE_CHECK } from "./owner-text-fixtures.js";

describe("owner text of the repeated-failure comment (issue #810)", () => {
  it("the repeated-failure comment of a merge-check run names it by its label, with no internal name outside code spans", () => {
    expect(REPEATED_MERGE_CHECK).toContain("The Merge check run failed twice in a row the same way: the worker hit an unexpected error.");
    const prose = REPEATED_MERGE_CHECK.replace(/`[^`]*`/g, "");
    expect(prose).not.toMatch(/[a-z]+-[a-z]+/);
    expect(prose).not.toMatch(/[a-z]+_[a-z]+/);
  });
});
