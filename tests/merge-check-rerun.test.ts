// One rerun of failing test files in a merge-check run (fake sandbox).

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkerId } from "../src/core/types.js";
import { MODE_KEY, SELECTION_ACTOR, type SelectionRecord, cleanCursor } from "../src/core/test-selection.js";
import { config } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";
import { issue, system } from "./helpers/store.js";
import { setup } from "./helpers/merge-record.js";

// A failing check list whose output names failing test files reruns only those files once, with the same command
// (design §4). A passing rerun is green, listing the flaky tests, and the list goes on; a failing rerun, one that
// cannot start, or a failure naming no test file stays red with the first failure. The install command and the UI
// check are never rerun.
describe("merge check run: one rerun of the failing test files (fake sandbox)", () => {
  const FAIL = " FAIL  tests/a.test.ts > suite > flaky\n FAIL  tests/b.test.ts > other > case\n";
  type Reply = { exit: number; out?: string } | "throw";

  /**
   * Each command's replies by its argv joined with spaces, one per call in order (then exit 0). `selection`: the
   * item's selection before push, recorded on an earlier finished run, with the project's mode set to `mode`.
   */
  async function rerunRun(replies: Record<string, Reply[]>, o: { ui?: true; selection?: SelectionRecord; mode?: "enforce" } = {}) {
    const repo = {
      ...config.repo, check_commands: [["npm", "test"], ["npm", "run", "lint"]],
      ...(o.ui ? { ui_check: { command: ["npm", "run", "check:responsive"], paths: ["web/"] } } : {}),
    };
    const f = await pipeline({ config: { repo } });
    f.sandbox.changedFiles = ["web/a.css"];
    const exec = f.sandbox.exec.bind(f.sandbox);
    f.sandbox.exec = async (h, cmd, eo) => {
      const r = await exec(h, cmd, eo);
      const reply = replies[cmd.join(" ")]?.shift();
      if (reply === "throw") throw new Error("spawn ENOENT");
      return reply === undefined ? r : { ...r, exit_code: reply.exit, stdout: reply.out ?? "" };
    };
    let { item } = await f.store.createWorkItem(issue(7), system);
    if (o.selection) {
      const queued = await f.store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {}, enqueue: { kind: "triage", idempotency_key: "t-1" } });
      if (!queued.ok) throw new Error("setup");
      item = queued.item;
      const run = (await f.store.claimRun({ worker_id: "earlier" as WorkerId, kinds: ["triage"], lease_ms: 60_000 }))!;
      await f.store.completeRun(run.id, run.lease!.token, { status: "succeeded", summary: "s", data: { test_selection: o.selection } });
    }
    if (o.mode) {
      await f.store.setLearnedSetting({ project: item.project, key: MODE_KEY, expected: null, value: JSON.stringify(o.mode), evidence_run_ids: [], window_end: "2025-12-31T00:00:00.000Z" as never, actor: SELECTION_ACTOR });
    }
    const moved = await f.store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
      enqueue: { kind: "merge-check", idempotency_key: "mc-1", input: { merge_check: { base_ref: "main", branches: [`factory/${item.id}`] } } },
    });
    if (!moved.ok) throw new Error("setup");
    expect(await f.w1.tick()).toBe(true);
    const outcome = (await f.runs(moved.item, "merge-check"))[0]!.outcome;
    return { commands: f.sandbox.commands, outcome, data: outcome?.status === "succeeded" ? outcome.data : {}, store: f.store, item };
  }

  it("a fail-then-pass test file is rerun alone, the list goes on, and the green result lists the flaky tests", async () => {
    const r = await rerunRun({ "npm test": [{ exit: 1, out: FAIL }] });
    expect(r.commands).toEqual(["npm ci", "npm test", "npm test -- tests/a.test.ts tests/b.test.ts", "npm run lint"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
    expect(r.data.flaky_tests).toEqual(["tests/a.test.ts > suite > flaky", "tests/b.test.ts > other > case"]);
  });

  it("a green result with no rerun lists no flaky tests", async () => {
    const r = await rerunRun({});
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
    expect(r.data).not.toHaveProperty("flaky_tests");
  });

  it("a rerun that fails too stays red with the failing tests named, and nothing more runs", async () => {
    const r = await rerunRun({ "npm test": [{ exit: 1, out: FAIL }], "npm test -- tests/a.test.ts tests/b.test.ts": [{ exit: 1, out: FAIL }] });
    expect(r.commands).toEqual(["npm ci", "npm test", "npm test -- tests/a.test.ts tests/b.test.ts"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", command: "npm test", how: "exited 1" } });
    expect(r.data.failing_tests).toEqual(["tests/a.test.ts > suite > flaky", "tests/b.test.ts > other > case"]);
    expect(r.data).not.toHaveProperty("flaky_tests");
  });

  // Test selection's revert (design §4, shadow mode): the list above runs whole in every mode.
  it("a failing file the item's enforced selection left out is a miss: named on the red result, and the mode goes back to shadow", async () => {
    const failing = { "npm test": [{ exit: 1, out: FAIL }], "npm test -- tests/a.test.ts tests/b.test.ts": [{ exit: 1, out: FAIL }] };
    const enforced: SelectionRecord = { mode: "enforce", full: false, files: ["tests/a.test.ts"], reason: "1 files" };
    const r = await rerunRun(failing, { selection: enforced, mode: "enforce" });
    expect(r.commands).toEqual(["npm ci", "npm test", "npm test -- tests/a.test.ts tests/b.test.ts"]);
    expect(r.data).toMatchObject({ result: "red", why: "checks", selection_miss: ["tests/b.test.ts"] });
    expect(await r.store.getLearnedSetting(r.item.project, MODE_KEY)).toMatchObject({ value: '"shadow"' });
    expect((await r.store.listLearnedSettingChanges(10)).map((c) => [c.key, c.old_value, c.new_value, c.actor])).toEqual([
      [MODE_KEY, '"enforce"', '"shadow"', SELECTION_ACTOR], [MODE_KEY, null, '"enforce"', SELECTION_ACTOR],
    ]);
    expect(await r.store.getCursor(cleanCursor(r.item.project))).toBeNull();

    // A selection made in shadow mode ran the whole command before push: its files decide nothing at the merge check.
    const shadow = await rerunRun(failing, { selection: { ...enforced, mode: "shadow" }, mode: "enforce" });
    expect(shadow.data).not.toHaveProperty("selection_miss");
    expect(await shadow.store.getLearnedSetting(shadow.item.project, MODE_KEY)).toMatchObject({ value: '"enforce"' });
  });

  it("a failure naming no test file is not rerun and stays red", async () => {
    const r = await rerunRun({ "npm test": [{ exit: 2, out: "Error: config not found\n" }] });
    expect(r.commands).toEqual(["npm ci", "npm test"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", command: "npm test", how: "exited 2", failing_tests: [] } });
  });

  it("a rerun that cannot start is red with the first failure", async () => {
    const r = await rerunRun({ "npm test": [{ exit: 1, out: FAIL }], "npm test -- tests/a.test.ts tests/b.test.ts": ["throw"] });
    expect(r.commands).toEqual(["npm ci", "npm test", "npm test -- tests/a.test.ts tests/b.test.ts"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", command: "npm test", how: "exited 1" } });
    expect(r.data.failing_tests).toEqual(["tests/a.test.ts > suite > flaky", "tests/b.test.ts > other > case"]);
  });

  it("the install command and the UI check are not rerun, even when their output names a test file", async () => {
    const install = await rerunRun({ "npm ci": [{ exit: 1, out: FAIL }] });
    expect(install.commands).toEqual(["npm ci"]);
    expect(install.outcome).toMatchObject({ data: { result: "red", command: "npm ci" } });
    const ui = await rerunRun({ "npm run check:responsive": [{ exit: 1, out: FAIL }] }, { ui: true });
    // The UI check's one more run is on the base alone (after its install command), never a rerun of test files.
    expect(ui.commands).toEqual(["npm ci", "npm test", "npm run lint", "npm run check:responsive", "npm ci", "npm run check:responsive"]);
    expect(ui.outcome).toMatchObject({ data: { result: "red", command: "npm run check:responsive" } });
  });
});

