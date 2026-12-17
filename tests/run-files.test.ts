import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { ClaudeCodeRunner } from "../src/impl/runner/claude-code-runner.js";
import type { Run, RunStatus } from "../src/shared/types.js";
import { RUN_FILES_GRACE_MS, UNKNOWN_RUN_FILES_GRACE_MS, sweepRunFiles } from "../src/worker/run-files.js";
import { recordingLog } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";

// Design 08-cleanup, agent homes: the claude-code runner keeps a home and a gate hook folder per run on this host.
// They go when the worker stores the run's final outcome, and a sweep removes those of finished runs unchanged for
// RUN_FILES_GRACE_MS. A queued or running run keeps its files; a run id the store does not know loses them after UNKNOWN_RUN_FILES_GRACE_MS.

const NOW = "2026-12-06T12:00:00.000Z";
const OLD = new Date(Date.parse(NOW) - RUN_FILES_GRACE_MS - 60_000);
const VERY_OLD = new Date(Date.parse(NOW) - UNKNOWN_RUN_FILES_GRACE_MS - 60_000);

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

/** A claude-code runner over temp homes and config folders; only its run-file methods are used. */
function runnerOver(): { runner: ClaudeCodeRunner; home: (id: string) => string; hooks: (id: string) => string } {
  root = mkdtempSync(join(tmpdir(), "sf-run-files-"));
  const homesDir = join(root, "homes"), claudeConfigDir = join(root, "claude-config");
  const runner = new ClaudeCodeRunner({ homesDir, claudeConfigDir } as ConstructorParameters<typeof ClaudeCodeRunner>[0]);
  return { runner, home: (id) => join(homesDir, id), hooks: (id) => join(claudeConfigDir, "gate-hooks", id) };
}

function made(path: string, at: Date): void {
  mkdirSync(join(path, "tmp"), { recursive: true });
  utimesSync(path, at, at);
}

describe("run files: removed when the stored run is final", () => {
  it("a finished run's files go when the worker stores its outcome", async () => {
    const p = await pipeline();
    const removed: string[] = [];
    Object.assign(p.runner, { removeRunFiles: async (id: string) => void removed.push(id) });
    const item = await p.submit();
    await p.step();
    const runs = await p.runs(item);
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) expect(["succeeded", "failed", "cancelled"]).toContain(r.status);
    expect(removed.sort()).toEqual(runs.map((r) => r.id).sort());
  });
});

describe("run files: the sweep", () => {
  it("removes a finished run's home and hook folder, keeps a running or queued run's, whatever their age", async () => {
    const { runner, home, hooks } = runnerOver();
    for (const id of ["run_done", "run_running", "run_queued"]) made(home(id), VERY_OLD);
    made(hooks("run_done"), OLD);
    made(hooks("run_running"), VERY_OLD);
    const statuses: Record<string, RunStatus> = { run_done: "succeeded", run_running: "running", run_queued: "queued" };
    const store = { getRun: async (id: string) => (statuses[id] ? ({ id, status: statuses[id] } as Run) : null) };
    const removed = await sweepRunFiles({ runner, store: store as never, clock: new FakeClock(NOW), log: recordingLog() });
    expect(removed).toBe(1);
    expect(existsSync(home("run_done"))).toBe(false);
    expect(existsSync(hooks("run_done"))).toBe(false);
    expect(existsSync(home("run_running"))).toBe(true);
    expect(existsSync(hooks("run_running"))).toBe(true);
    expect(existsSync(home("run_queued"))).toBe(true);
  });

  it("removes an unknown run id's home and hook folder after 24 hours, keeps it within them, and a second sweep removes nothing", async () => {
    const { runner, home, hooks } = runnerOver();
    made(home("coordinator-old"), VERY_OLD);
    made(hooks("coordinator-old"), VERY_OLD);
    made(home("coordinator-new"), OLD);
    const d = { runner, store: { getRun: async () => null } as never, clock: new FakeClock(NOW), log: recordingLog() };
    expect(await sweepRunFiles(d)).toBe(1);
    expect(existsSync(home("coordinator-old"))).toBe(false);
    expect(existsSync(hooks("coordinator-old"))).toBe(false);
    expect(existsSync(home("coordinator-new"))).toBe(true);
    expect(await sweepRunFiles(d)).toBe(0);
  });

  it("keeps a finished run's home that changed within the grace period", async () => {
    const { runner, home } = runnerOver();
    made(home("run_recent"), new Date(Date.parse(NOW) - 60_000));
    const store = { getRun: async (id: string) => ({ id, status: "failed" }) as Run };
    expect(await sweepRunFiles({ runner, store: store as never, clock: new FakeClock(NOW), log: recordingLog() })).toBe(0);
    expect(existsSync(home("run_recent"))).toBe(true);
  });

  it("a runner that keeps no run files: nothing is read", async () => {
    let reads = 0;
    const store = { getRun: async () => { reads++; return null; } };
    const runner = { run: async () => { throw new Error("unused"); } };
    expect(await sweepRunFiles({ runner: runner as never, store: store as never, clock: new FakeClock(NOW), log: recordingLog() })).toBe(0);
    expect(reads).toBe(0);
  });
});

describe("run files: the claude-code runner's removal", () => {
  it("is idempotent and never leaves the homes folder", async () => {
    const { runner, home } = runnerOver();
    made(home("run_a"), OLD);
    mkdirSync(join(root, "keep"));
    await runner.removeRunFiles("run_a");
    await runner.removeRunFiles("run_a");
    expect(existsSync(home("run_a"))).toBe(false);
    for (const bad of ["..", "../keep", "run_a/..", ""]) await runner.removeRunFiles(bad);
    expect(existsSync(join(root, "keep"))).toBe(true);
    expect(existsSync(join(root, "homes"))).toBe(true);
  });
});
