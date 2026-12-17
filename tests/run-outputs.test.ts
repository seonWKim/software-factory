import { describe, expect, it } from "vitest";
import { ClaudeCodeRunner } from "../src/impl/runner/claude-code-runner.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import type { ExecResult, Sandbox } from "../src/shared/sandbox.js";
import type { Run, RunId, WorkItemId } from "../src/shared/types.js";
import { outputRecorder } from "../src/worker/support.js";
import { PROGRESS_RECORD_MS, folderState, progressRecorder, watchFolder } from "../src/shared/run-progress.js";
import { runProcess } from "../src/impl/process/run-process.js";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Read } from "../src/worker/tools/index.js";
import { claimNext } from "./helpers/bus-claim.js";
import { pipeline, started } from "./helpers/harness.js";
import { issue, newStore, system, w1 } from "./helpers/store.js";

// Design 05-restarts, run progress: the worker stores when a run last made progress (`last_progress_at`) and the
// newest tool it started (`last_tool`) on model output, a tool call start and a run folder change, at most once per
// 30 s, conditional on the run still running under the writer's lease. `last_output_at` is unchanged.

const LEASE = 60_000;
const flush = () => new Promise((r) => setTimeout(r, 10)); // the recorders do not await their writes

async function progressOf(store: Parameters<typeof storeSql>[0], id: RunId) {
  const [row] = await storeSql(store).all("SELECT last_progress_at, last_tool, last_output_at FROM worker_runs WHERE id = ?", [id]);
  return row as { last_progress_at: string | null; last_tool: string | null; last_output_at: string | null };
}

async function claimed() {
  const { store, clock } = await newStore();
  await store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "o/r#1:triage" } });
  const run = (await claimNext(store, clock, w1, ["triage"]))!;
  return { store, clock, run };
}

describe("worker_runs progress columns", () => {
  it("the migration adds last_progress_at and last_tool, with no backfill", async () => {
    const { store, run } = await claimed();
    const columns = (await storeSql(store).all("PRAGMA table_info(worker_runs)")).map((c) => c.name);
    expect(columns).toEqual(expect.arrayContaining(["last_progress_at", "last_tool", "last_output_at"]));
    expect(await progressOf(store, run.id)).toMatchObject({ last_progress_at: null, last_tool: null });
  });
});

describe("recordRunProgress", () => {
  it("stores only while the run is running with the given lease token; a null tool keeps the last one", async () => {
    const { store, clock, run } = await claimed();
    const token = run.lease!.token;
    expect(await store.recordRunProgress(run.id, token, "Bash")).toBe(true);
    expect(await progressOf(store, run.id)).toEqual({ last_progress_at: clock.now().toISOString(), last_tool: "Bash", last_output_at: null });
    clock.advance(1_000);
    expect(await store.recordRunProgress(run.id, token, null)).toBe(true);
    expect(await progressOf(store, run.id)).toMatchObject({ last_progress_at: clock.now().toISOString(), last_tool: "Bash" });
    const kept = clock.now().toISOString();
    clock.advance(1_000);
    // A stale token writes nothing; nor does a finished run.
    expect(await store.recordRunProgress(run.id, token + 1, "Edit")).toBe(false);
    expect(await store.heartbeat(run.id, token, LEASE)).toMatchObject({ ok: true });
    await store.completeRun(run.id, token, { status: "succeeded", summary: "", data: {} });
    expect(await store.recordRunProgress(run.id, token, "Edit")).toBe(false);
    expect(await progressOf(store, run.id)).toMatchObject({ last_progress_at: kept, last_tool: "Bash", last_output_at: null });
  });
});

describe("progressRecorder", () => {
  function recorder() {
    const clock = new FakeClock();
    const writes: { at: number; tool: string | null }[] = [];
    const store = {
      recordRunProgress: async (_id: RunId, _token: number, tool: string | null) => { writes.push({ at: clock.now().getTime(), tool }); return true; },
      recordRunOutput: async () => true,
    };
    const run: Pick<Run, "id" | "lease"> = { id: "run_1" as RunId, lease: { owner: w1, token: 7, expires_at: clock.now().toISOString() } as Run["lease"] };
    const d = { store, clock } as unknown as Parameters<typeof progressRecorder>[0];
    return { clock, writes, record: progressRecorder(d, run), d, run };
  }

  it("writes at once, then at most once per interval; the next write carries the newest tool name", async () => {
    const { clock, writes, record } = recorder();
    const start = clock.now().getTime();
    record(); // model output
    clock.advance(5_000);
    record("Read"); // inside the window: not written
    record("Bash");
    clock.advance(PROGRESS_RECORD_MS - 5_000 - 1);
    record(); // still inside
    clock.advance(1);
    record(); // a folder change, one interval later: carries the newest tool
    clock.advance(PROGRESS_RECORD_MS);
    record("Edit");
    await flush();
    expect(writes).toEqual([
      { at: start, tool: null },
      { at: start + PROGRESS_RECORD_MS, tool: "Bash" },
      { at: start + 2 * PROGRESS_RECORD_MS, tool: "Edit" },
    ]);
  });

  it("leaves outputRecorder's own throttle as it was", async () => {
    const { clock, d, run } = recorder();
    let outputs = 0;
    (d.store as unknown as { recordRunOutput: () => Promise<boolean> }).recordRunOutput = async () => { outputs++; return true; };
    const output = outputRecorder(d as unknown as Parameters<typeof outputRecorder>[0], run, 600_000);
    output();
    clock.advance(29_999);
    output();
    clock.advance(1);
    output();
    await flush();
    expect(outputs).toBe(2);
  });
});

describe("watchFolder", () => {
  it("checks the run folder once per interval on the clock, reports a change, and stops when the signal aborts", async () => {
    const clock = new FakeClock();
    const states = ["a", "a", "b", null, "c"];
    let reads = 0, changes = 0;
    const stop = new AbortController();
    const done = watchFolder(clock, stop.signal, async () => { reads++; return states.shift() ?? "c"; }, () => changes++);
    await flush();
    expect(reads).toBe(0); // a step shorter than one interval runs no listing
    const tick = async () => { clock.advance(PROGRESS_RECORD_MS); await flush(); };
    await tick(); // a: the first state
    expect(reads).toBe(1);
    await tick(); // a: unchanged
    expect(changes).toBe(0);
    await tick(); // b: changed
    expect(changes).toBe(1);
    await tick(); // unreadable: skipped
    await tick(); // c: changed from b
    expect(changes).toBe(2);
    stop.abort();
    await done;
    const after = reads;
    await tick();
    expect(reads).toBe(after);
  });
});

describe("the worker records progress", () => {
  it("from the runner's on_output, with the tool name, throttled to one write per interval, beside last_output_at", async () => {
    const seen: Awaited<ReturnType<typeof progressOf>>[] = [];
    let f: Awaited<ReturnType<typeof pipeline>> | null = null;
    let start = "";
    f = await pipeline({
      implement: async (spec) => {
        const [run] = (await f!.store.listRuns(spec.work_item_id)).filter((r) => r.status === "running");
        start = f!.clock.now().toISOString();
        spec.on_output!();
        await flush();
        seen.push(await progressOf(f!.store, run!.id));
        f!.clock.advance(10_000);
        spec.on_output!("Bash"); // within 30 s: not written
        await flush();
        seen.push(await progressOf(f!.store, run!.id));
        f!.clock.advance(20_000);
        spec.on_output!();
        await flush();
        seen.push(await progressOf(f!.store, run!.id));
        return { output: { summary: "s", next_steps: "n" } };
      },
    });
    await f.submit();
    await f.step();
    const at = (ms: number) => new Date(Date.parse(start) + ms).toISOString();
    expect(seen).toEqual([
      { last_progress_at: start, last_tool: null, last_output_at: start },
      { last_progress_at: start, last_tool: null, last_output_at: start },
      { last_progress_at: at(30_000), last_tool: "Bash", last_output_at: at(30_000) },
    ]);
  });
});

describe("ClaudeCodeRunner passes the started tool's name through on_output", () => {
  it("names the newest tool_use of a chunk; other model output passes none", async () => {
    const sandbox: Sandbox = {
      create: async () => ({ id: "s", workdir: "/w" }),
      updateBase: async () => "base",
      exec: async (_h, _cmd, opts): Promise<ExecResult> => {
        let stdout = "";
        for (const event of [
          { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } },
          { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }, { type: "tool_use", id: "t2", name: "Grep", input: {} }] } },
          { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }, { type: "tool_result", tool_use_id: "t2" }] } },
          { type: "result", subtype: "success", is_error: false, result: "{}", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 },
        ]) {
          const chunk = `${JSON.stringify(event)}\n`;
          stdout += chunk;
          opts.onStdout?.(chunk);
        }
        return { exit_code: 0, signal: null, stdout, stderr: "", timed_out: false };
      },
      copyIn: async () => {},
      copyOut: async () => {},
      destroy: async () => {},
    };
    const homes = `${process.env.TMPDIR ?? "/tmp"}/sf-run-outputs-test`;
    const runner = new ClaudeCodeRunner({
      sandbox,
      secrets: { get: async () => ({ reveal: () => "x" }) as never, valuesForScan: async () => [] },
      claudeConfigDir: `${homes}/cfg`,
      homesDir: homes,
      models: { cheap: "haiku", standard: "sonnet", strong: "opus" },
    });
    const tools: (string | undefined)[] = [];
    const spec: AgentRunSpec = {
      run_id: "run_1" as RunId, work_item_id: "wi_1" as WorkItemId, role: "triage", sandbox: { id: "s", workdir: "/w" },
      system_prompt: "s", prompt: "p", tools: [Read], tool_grants: [], lease_token: 1, env_allowlist: {}, deny_paths: [],
      writable_paths: [], model_class: "cheap", timeout_ms: 30_000, stall_ms: 10_000, first_output_ms: 10_000,
      signal: new AbortController().signal, on_output: (tool) => tools.push(tool),
    };
    await runner.run(spec);
    expect(tools).toEqual([undefined, "Grep", undefined]);
  });
});

describe("folderState", () => {
  it("reads the run folder from file sizes and times, so a clean filter the agent planted never runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sbx_"));
    const marker = join(dir, "..", `${basename(dir)}-filter-ran`);
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
    const sandbox = { exec: (h: { workdir: string }, cmd: readonly string[], o: { env: Record<string, string> }) => runProcess(cmd, { cwd: h.workdir, env: o.env }) } as unknown as Sandbox;
    const w = { d: { sandbox, toolEnv: env }, cfg: { repo: { path: dir, base_branch: "main" } } };
    const handle = { id: "sbx_0000abcd", workdir: dir };
    const sh = (s: string) => runProcess(["sh", "-c", s], { cwd: dir, env });
    try {
      await sh("git init -q . && echo one > a.txt && git -c user.email=t@t -c user.name=t add a.txt && git -c user.email=t@t -c user.name=t commit -qm one");
      await sh(`git config filter.x.clean 'touch ${marker}; cat' && echo '* filter=x' > .gitattributes`);
      const before = await folderState(w, handle);
      expect(before).toContain("a.txt");
      await writeFile(join(dir, "a.txt"), "one two\n");
      const after = await folderState(w, handle);
      expect(after).not.toBe(before);
      expect(existsSync(marker)).toBe(false);
      await sh("git add a.txt"); // the planted filter is live: a git call that reads the config runs it
      expect(existsSync(marker)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(marker, { force: true });
    }
  });
});

describe("an open interactive session records run progress (design 05-restarts)", () => {
  async function open(stale = false) {
    const h = await started();
    let listing = "a 1";
    let lists = 0;
    const exec = h.sandbox.exec.bind(h.sandbox);
    h.sandbox.exec = async (handle, cmd, o) => {
      if (cmd[0] !== "find") return exec(handle, cmd, o);
      lists++;
      return { exit_code: 0, signal: null, stdout: listing, stderr: "", timed_out: false } as ExecResult;
    };
    const stop = new AbortController();
    const done = h.sessions.heartbeat(stale ? { ...h.file, token: h.file.token + 99 } : h.file, stop.signal);
    const tick = async (ms: number) => { h.clock.advance(ms); await flush(); };
    return { h, stop, done, tick, lists: () => lists, change: (v: string) => { listing = v; } };
  }

  it("a changed run folder sets last_progress_at; an unchanged listing writes nothing", async () => {
    const { h, stop, done, tick, change } = await open();
    await tick(PROGRESS_RECORD_MS); // the first listing is the baseline
    expect((await progressOf(h.store, h.file.run_id)).last_progress_at).toBeNull();
    await tick(PROGRESS_RECORD_MS); // unchanged
    expect((await progressOf(h.store, h.file.run_id)).last_progress_at).toBeNull();
    change("a 2");
    await tick(PROGRESS_RECORD_MS);
    expect((await progressOf(h.store, h.file.run_id)).last_progress_at).toBe(h.clock.now().toISOString());
    stop.abort();
    await done;
  });

  it("after stop no further listing runs and no git command starts", async () => {
    const { h, stop, done, tick, lists } = await open();
    await tick(PROGRESS_RECORD_MS);
    stop.abort();
    expect(await done).toBe("stopped");
    const before = lists(), git = h.sandbox.gitCalls.length;
    await tick(PROGRESS_RECORD_MS * 3);
    expect(lists()).toBe(before);
    expect(h.sandbox.gitCalls.length).toBe(git);
  });

  it("after a refused renewal the watch ends too", async () => {
    const { h, done, tick, lists } = await open(true);
    await tick(PROGRESS_RECORD_MS);
    expect(await done).toBe("ended");
    const before = lists(), git = h.sandbox.gitCalls.length;
    await tick(PROGRESS_RECORD_MS * 3);
    expect(lists()).toBe(before);
    expect(h.sandbox.gitCalls.length).toBe(git);
  });
});
