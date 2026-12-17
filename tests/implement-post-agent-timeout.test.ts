import { describe, expect, it } from "vitest";
import type { RunOutcome } from "../src/core/types.js";
import type { ExecOptions, ExecResult, SandboxHandle } from "../src/interfaces/sandbox.js";
import implementKind from "../src/worker/runs/implement/implement.run.js";
import { pipeline } from "./helpers/harness.js";
import { waitFor } from "./helpers/fakes/config.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// The implement run's post-agent step (design 10-event-driven): the base sync, the before_finish pack checks, the
// pre-push gates, the pre-push checks and their fix turns run in one named step with its own start_to_close. A
// pre-push check that hangs is stopped when the step's limit passes, not at the run's 7-day deadline, and the run's
// commits stay on its wip branch for the retry.

type Failed = Extract<RunOutcome, { status: "failed" }>;
type Harness = Awaited<ReturnType<typeof pipeline>>;
const WIP_HEAD = "wiphead1";
const LIMIT = 2 * 3_600_000; // the post-agent step's start_to_close

/** A pipeline whose first implement agent makes one commit (HEAD moves to WIP_HEAD); `npm test` hangs until its signal aborts when `hang`. */
async function harness(hang: boolean) {
  let f: Harness | null = null;
  f = await pipeline({
    implement: () => {
      f!.sandbox.head = `${WIP_HEAD}\n`;
      return { output: { summary: "the summary", next_steps: "the next steps" } };
    },
  });
  const state = { started: false, stopped: false };
  const exec = f.sandbox.exec.bind(f.sandbox);
  f.sandbox.exec = async (h: SandboxHandle, cmd: readonly string[], o: ExecOptions): Promise<ExecResult> => {
    if (!hang || cmd.join(" ") !== "npm test") return exec(h, cmd, o);
    state.started = true;
    // Never returns on its own: only the abort of its signal ends it, as a killed process.
    await new Promise<void>((resolve) => {
      if (o.signal?.aborted) return resolve();
      o.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    state.stopped = true;
    return { exit_code: 1, signal: "SIGTERM", stdout: "", stderr: "aborted", timed_out: false };
  };
  return { f, state };
}

/** Triage, then claim the implement run on w1 and leave its tick running. */
async function startImplement(f: Harness) {
  const it0 = await f.submit();
  while (await requestThenTick(f.store, f.clock, () => f.w1.tick())) {
    await f.controller.tickRuns();
    if ((await f.runs(it0, "implement")).length) break;
  }
  return { it0, running: requestThenTick(f.store, f.clock, () => f.w1.tick()) };
}

describe("implement post-agent step", () => {
  it("a pre-push check that never returns fails the run as a step timeout within the step's limit, not at its deadline", async () => {
    const { f, state } = await harness(true);
    const { it0, running } = await startImplement(f);
    await waitFor(() => state.started, "the hanging pre-push check", 200, 20_000);
    const begun = f.clock.now().getTime();

    // One heartbeat past the step's limit: the engine aborts the step, and the check's signal with it.
    f.clock.advance(LIMIT + f.config.heartbeat_ms);
    const ended = await Promise.race([running.then(() => "ended"), new Promise((r) => setTimeout(() => r("still running"), 10_000))]);
    expect(ended).toBe("ended");
    expect(state.stopped).toBe(true);

    const [run] = await f.runs(it0, "implement");
    const outcome = run!.outcome as Failed;
    expect(outcome).toMatchObject({ status: "failed", error_code: "start_to_close", infra: true });
    expect(outcome.detail).toContain("post-agent");
    // Within the step's limit (one heartbeat late at most), long before the run's deadline.
    expect(f.clock.now().getTime() - begun).toBeLessThanOrEqual(LIMIT + f.config.heartbeat_ms);
    expect(f.clock.now().getTime()).toBeLessThan(Date.parse(run!.created_at) + implementKind.timeouts.schedule_to_close_ms);
  });

  it("keeps the stopped run's commits on its wip branch, and the retry starts from them", async () => {
    const { f, state } = await harness(true);
    const { it0, running } = await startImplement(f);
    await waitFor(() => state.started, "the hanging pre-push check", 200, 20_000);
    f.clock.advance(LIMIT + f.config.heartbeat_ms);
    await running;
    await f.controller.tickRuns();

    const [failed, queued] = await f.runs(it0, "implement");
    const outcome = failed!.outcome as Failed;
    const wip = outcome.wip!;
    expect(wip).toMatchObject({ branch: `factory/wip/${it0.id}/${failed!.id}`, head: WIP_HEAD, continue: true });
    const pushes = f.broker.calls.filter((c) => c.name === "forge.push_branch").map((c) => (c.args as { branch: string }).branch);
    expect(pushes).toContain(wip.branch);
    expect(pushes).not.toContain(`factory/${it0.id}`);
    expect(queued?.input?.wip).toEqual(wip);
  });

  it("checks that finish in time: the run succeeds and opens its change as before", async () => {
    const { f } = await harness(false);
    const it0 = await f.submit();
    await f.step();
    const [run] = await f.runs(it0, "implement");
    expect(run!.outcome).toMatchObject({ status: "succeeded" });
    expect(f.sandbox.commands).toContain("npm test");
    expect(await f.item(it0)).toMatchObject({ stage: "REVIEW" });
  });
});
