import { describe, expect, it } from "vitest";
import { autoFactory } from "./helpers/classifier.js";

// wi_dda6a02d: the default answer's done-when said the task closes with no edit, and auto mode still ran implement.
const CLOSES = {
  text: "Reverse decision 1 so the empty Chat page offers Continue your last chat?",
  default: "no",
  owner_only: false,
  options: ["yes", "no"],
  option_changes: [{ option: "no", extra_paths: [], done_when: ["The task closes with no edit"], closes_item: true }],
};

describe("auto mode and an option that closes the item (design 04-spec-gate-commands, 2026-11-30)", { timeout: 60_000 }, () => {
  it("a default marked closes_item closes the spec at approval as wont_do, with no implement run queued", async () => {
    const f = await autoFactory({ spec: { decisions: [CLOSES] } });
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "CLOSED", close_reason: "wont_do", blocked_on: "none" });
    expect((await f.store.listRuns(id)).map((r) => r.kind)).not.toContain("implement");
    const a = (await f.changes(id)).find((c) => c.reason === "spec_approved")!;
    expect(a.detail?.note).toContain('decision 1 answered "no"');
    expect((await f.messages(id, "<!-- factory:spec:")).join("\n")).toContain("the approval closes the item at approval");
  });

  it("a default that is not marked still approves into the implement run, as before", async () => {
    const f = await autoFactory({ spec: { decisions: [{ ...CLOSES, default: "yes" }] } });
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "RUNNING", close_reason: null });
    // The implement run is queued, or held by the Rule of Two with its key (RFC 0015 §8).
    const a = (await f.changes(id)).find((c) => c.reason === "spec_approved")!;
    const queued = (await f.store.listRuns(id)).some((r) => r.kind === "implement");
    expect(queued || a.detail?.held_run_kind === "implement").toBe(true);
    expect(a.detail?.note).toBeUndefined();
  });
});
