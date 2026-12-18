import { describe, expect, it } from "vitest";
import { stallConfig } from "../src/config-values.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { AGENT_STALLED, failureClass, retryClears, retryDelayMs, retryKey } from "../src/shared/policy.js";
import { RECURRING_FAILURE, type RunKind, type RunOutcome, type Timestamp } from "../src/shared/types.js";
import type { LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { localWithOffset } from "../src/shared/plain-words.js";
import { modelStallChecks, modelStallLine } from "../src/ui/factory-status.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { EgressScanner } from "../src/shared/egress-scanner.js";
import { TAIL_CHARS } from "../src/worker/support.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { claimNext, claimRequested } from "./helpers/bus-claim.js";
import { pipeline } from "./helpers/harness.js";
import { issue, newStore, system, w1, w2 } from "./helpers/store.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// Design §5 Restarts, stalls: a run that ends `stalled` (the model printed nothing for stall_ms) is an infra
// failure (decision of 2026-11-23): its retry is queued under the step's key with backoff, it counts toward
// max_restart, and three stalls in a row in one step hold the item (`recurring_failure`) until /retry. When no other
// running run got model output, every claim also pauses (`model_stall`) until a probe on the cheap model answers.

const PROBE_MS = 600_000;
const iso = (ms: number) => new Date(ms).toISOString() as Timestamp;
const failed = (error_code: string, infra = false): RunOutcome => ({ status: "failed", error_code, detail: "", infra });

/** An LLM whose answers are scripted: true answers, false fails (stop_reason error), "throw" throws. */
function probeLLM(answers: (boolean | "throw")[]) {
  const requests: LLMRequest[] = [];
  return {
    requests,
    complete: async (req: LLMRequest): Promise<LLMResponse> => {
      requests.push(req);
      const a = answers.shift() ?? true;
      if (a === "throw") throw new Error("spawn failed");
      return { text: a ? "OK" : "", stop_reason: a ? "end" : "error", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } };
    },
  };
}

/** A pipeline whose first implement run stalls, and a second controller that runs the probes with `llm`. */
async function stalled(answers: (boolean | "throw")[] = [], error = "no model output for stall_ms (300000 ms) with no tool call open") {
  let first = true;
  const f = await pipeline({
    implement: () => {
      if (first) {
        first = false;
        return { status: "stalled", output: null, error };
      }
      return { output: { summary: "the summary", next_steps: "the next steps" } };
    },
  });
  const llm = probeLLM(answers);
  const prober = new ControllerRole({ store: f.store, source: f.source, auth: new FakeAuth(), clock: f.clock, config: f.config, log: f.log, scanner: cleanScanner, llm });
  const a = await f.submit();
  await requestThenTick(f.store, f.clock, () => f.w1.tick()); // triage
  await f.controller.tickRuns();
  const stalledAt = f.clock.now().getTime();
  await requestThenTick(f.store, f.clock, () => f.w1.tick()); // implement: stalls
  await f.controller.tickRuns();
  return { ...f, a, llm, prober, stalledAt };
}

describe("failureClass", () => {
  it("agent_stalled is an infra failure, whatever its infra flag says, and a plain retry clears it", () => {
    expect(failureClass(failed(AGENT_STALLED))).toBe("infra");
    expect(failureClass(failed(AGENT_STALLED, true))).toBe("infra");
    expect(retryClears(failed(AGENT_STALLED))).toBe(true);
    expect(failureClass(failed("agent_timed_out", true))).toBe("infra");
    expect(failureClass(failed("agent_failed"))).toBe("task");
    expect(failureClass(failed("rate_limited"))).toBe("rate_limited");
  });
});

describe("stalled runs", () => {
  it("are stored with agent_stalled, not agent_timed_out, and requeued as an infra failure with backoff", async () => {
    const f = await stalled();
    const [run, retry] = await f.runs(f.a, "implement");
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: AGENT_STALLED, infra: false });
    expect(run!.outcome).not.toMatchObject({ error_code: "agent_timed_out" });

    // One retry under the step's key plus the retry suffix, not before the stall + the first backoff; one restart.
    const backoff = retryDelayMs(1, f.config.retry_base_ms, f.config.retry_max_ms);
    expect(retry).toMatchObject({ status: "queued", idempotency_key: retryKey(run!.idempotency_key), not_before: iso(Date.parse(run!.finished_at!) + backoff) });
    expect(await f.runs(f.a, "implement")).toHaveLength(2);
    expect(await f.item(f.a)).toMatchObject({ stage: "RUNNING", blocked_on: "none", restart_count: 1 });
    const change = (await f.store.listStateChanges(f.a.id)).find((c) => c.detail?.run_id === run!.id);
    expect(change).toMatchObject({ reason: "run_retry_scheduled", detail: { failure: "infra", task_failures: 0, infra_failures: 1 } });

    // Applying it again enqueues nothing more.
    await f.controller.applyRun(run!);
    expect(await f.runs(f.a, "implement")).toHaveLength(2);
  });

  it("a first-output stall records agent_stalled and starts the model_stall pause, as a silence stall does", async () => {
    const f = await stalled([], "no model output within first_output_ms (180000 ms)");
    const [run, retry] = await f.runs(f.a, "implement");
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: AGENT_STALLED, infra: false });
    expect(retry).toMatchObject({ status: "queued", idempotency_key: retryKey(run!.idempotency_key) });
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(f.stalledAt + PROBE_MS));
  });

  it("a stalled run is retried with backoff without a person", async () => {
    const f = await stalled([true]);
    const [, retry] = await f.runs(f.a, "implement");
    // The probe answers: the pause ends, but the retry still waits out its backoff.
    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    expect(await f.store.getClaimPause("model_stall")).toBeNull();
    expect(retry!.not_before! <= f.clock.now().toISOString()).toBe(true);
    await f.step();
    expect((await f.runs(f.a, "implement")).map((r) => r.status)).toEqual(["failed", "succeeded"]);
    expect(await f.item(f.a)).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
    expect((await f.store.listStateChanges(f.a.id)).map((c) => c.reason)).not.toContain("retry_requested");
  });

  it("while the stall pause is in effect, a claim returns null for every run kind", async () => {
    const f = await stalled();
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(f.stalledAt + PROBE_MS));
    const kinds: RunKind[] = ["triage", "implement", "review", "update", "resolve"];
    for (const [i, kind] of kinds.entries()) {
      await f.store.createWorkItem(issue(100 + i), system, { enqueue: { kind, idempotency_key: `k-${kind}` } });
    }
    for (const kind of kinds) expect(await claimNext(f.store, f.clock, w1, [kind])).toBeNull();
    expect(await claimNext(f.store, f.clock, w1, kinds)).toBeNull();
    // Still paused once the probe time has passed but no probe has answered.
    f.clock.advance(PROBE_MS + 1);
    expect(await claimNext(f.store, f.clock, w1, kinds)).toBeNull();
    expect(await requestThenTick(f.store, f.clock, () => f.w2.tick())).toBe(false);
  });

  it("a failed probe moves the pause 10 minutes later; a successful one lets claims resume and the retry completes", async () => {
    const f = await stalled([false, "throw", true]);
    // Before the probe time nothing is asked.
    f.clock.advance(PROBE_MS - 1);
    await f.prober.tickModelProbe();
    expect(f.llm.requests).toHaveLength(0);

    f.clock.advance(1);
    await f.prober.tickModelProbe();
    expect(f.llm.requests).toHaveLength(1);
    expect(f.llm.requests[0]).toMatchObject({ model_class: "cheap", messages: [{ role: "user" }] });
    expect(f.llm.requests[0]!.messages).toHaveLength(1);
    const t1 = f.clock.now().getTime();
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(t1 + PROBE_MS));
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(false);

    // A probe that throws is a failed probe too.
    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    const t2 = f.clock.now().getTime();
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(t2 + PROBE_MS));
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(false);
    expect(await modelStallLine(f.store)).toBe(`agents paused: model not answering since ${localWithOffset(iso(f.stalledAt))}, next probe at ${localWithOffset(iso(t2 + PROBE_MS))}`);
    expect(await modelStallChecks(f.store)).toEqual([{ ok: false, msg: "agents paused: model not answering", since: iso(f.stalledAt), next: iso(t2 + PROBE_MS) }]);

    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    expect(f.llm.requests).toHaveLength(3);
    expect(f.llm.requests.every((r) => r.model_class === "cheap")).toBe(true);
    expect(await f.store.getClaimPause("model_stall")).toBeNull();
    expect(await modelStallLine(f.store)).toBeNull();

    await f.step();
    expect((await f.runs(f.a, "implement")).map((r) => r.status)).toEqual(["failed", "succeeded"]);
    expect(await f.item(f.a)).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
    // No more probes once the pause ended.
    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    expect(f.llm.requests).toHaveLength(3);
  });

  it("a stall after a pause ended starts a new one with a new since time", async () => {
    const f = await stalled([true]);
    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    expect(await modelStallLine(f.store)).toBeNull();
    f.clock.advance(5_000);
    const again = f.clock.now().getTime();
    const p = await f.store.pauseClaims(iso(again + PROBE_MS), "model_stall");
    expect(p).toMatchObject({ started: true, resume_at: iso(again + PROBE_MS) });
    expect(await modelStallLine(f.store)).toBe(`agents paused: model not answering since ${localWithOffset(iso(again))}, next probe at ${localWithOffset(iso(again + PROBE_MS))}`);
    // A second stall during the same pause starts nothing and keeps the since time.
    f.clock.advance(1_000);
    expect(await f.store.pauseClaims(iso(again + 1_000 + PROBE_MS), "model_stall")).toMatchObject({ started: false });
    expect(await modelStallLine(f.store)).toBe(
      `agents paused: model not answering since ${localWithOffset(iso(again))}, next probe at ${localWithOffset(iso(again + 1_000 + PROBE_MS))}`,
    );
  });
});

describe("one silent run or a silent model (decision of 2026-11-20)", () => {
  const STALL_MS = 300_000;

  /**
   * Another item's review run is running (worker w2) and got model output `outputAgo` ms before item `a`'s implement
   * run stalls; `outputAgo` null: it never got any. Then the stall is applied.
   */
  async function stallBeside(outputAgo: number | null, answers: (boolean | "throw")[] = []) {
    let first = true;
    const f = await pipeline({
      implement: () => (first ? ((first = false), { status: "stalled", output: null, error: "silent" }) : { output: { summary: "s", next_steps: "n" } }),
      // The other review run is left running: the slot cap counts every running run, so allow a few.
      config: { workers: 4 },
    });
    const llm = probeLLM(answers);
    const prober = new ControllerRole({ store: f.store, source: f.source, auth: new FakeAuth(), clock: f.clock, config: f.config, log: f.log, scanner: cleanScanner, llm });
    const a = await f.submit();
    await requestThenTick(f.store, f.clock, () => f.w1.tick()); // triage
    await f.controller.tickRuns();
    const { item: reviewed } = await f.store.createWorkItem(issue(300), system, { enqueue: { kind: "review", idempotency_key: "other-review" } });
    const other = (await claimRequested(f.store, f.clock, (await f.store.listRuns(reviewed.id))[0]!, w2, ["review"], 3_600_000))!;
    if (outputAgo !== null) {
      expect(await f.store.recordRunOutput(other.id, other.lease!.token)).toBe(true);
      f.clock.advance(outputAgo);
    }
    const stalledAt = f.clock.now().getTime();
    await requestThenTick(f.store, f.clock, () => f.w1.tick()); // implement: stalls
    await f.controller.tickRuns();
    return { ...f, a, other, llm, prober, stalledAt };
  }

  it("the worker stores a running run's last model output time from the runner's on_output, at most once per 30 s", async () => {
    const seen: (string | null)[] = [];
    let f: Awaited<ReturnType<typeof pipeline>> | null = null;
    const read = async () => {
      await new Promise((r) => setTimeout(r, 10)); // the write is not awaited by the runner's callback
      seen.push(await f!.store.latestRunningOutput());
    };
    f = await pipeline({
      implement: async (spec) => {
        const start = f!.clock.now().toISOString();
        spec.on_output!();
        await read();
        f!.clock.advance(10_000);
        spec.on_output!(); // within 30 s of the last write: not written
        await read();
        f!.clock.advance(20_000);
        spec.on_output!();
        await read();
        seen.push(start);
        return { output: { summary: "s", next_steps: "n" } };
      },
    });
    await f.submit();
    await f.step();
    const [start] = seen.splice(3);
    expect(seen).toEqual([start, start, iso(Date.parse(start!) + 30_000)]);
    // Once the run finished, it is no longer read.
    expect(await f.store.latestRunningOutput()).toBeNull();
  });

  it("another run got output a minute ago: no global pause, no hold, the retry waits out its backoff", async () => {
    const f = await stallBeside(60_000);
    expect(await f.store.getClaimPause("model_stall")).toBeNull();
    const [run, retry] = await f.runs(f.a, "implement");
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: AGENT_STALLED });
    expect(retry).toMatchObject({ status: "queued", idempotency_key: retryKey(run!.idempotency_key) });
    expect(await f.item(f.a)).toMatchObject({ stage: "RUNNING", blocked_on: "none", restart_count: 1 });
    expect((await f.store.listStateChanges(f.a.id)).map((c) => c.reason)).not.toContain(RECURRING_FAILURE);

    // Other items are claimed at once; the retry once its backoff passed. No probe was asked.
    await f.store.createWorkItem(issue(301), system, { enqueue: { kind: "triage", idempotency_key: "next-triage" } });
    const next = await claimNext(f.store, f.clock, w1, ["triage", "implement"]);
    expect(next).toMatchObject({ kind: "triage", status: "running" });
    expect(next!.work_item_id).not.toBe(f.a.id);
    f.clock.set(retry!.not_before!);
    expect((await claimNext(f.store, f.clock, w1, ["implement"]))?.id).toBe(retry!.id);
    await f.prober.tickModelProbe();
    expect(f.llm.requests).toHaveLength(0);
  });

  it("every running run is silent past stall_ms: the global pause is set and the probe runs as before", async () => {
    const f = await stallBeside(STALL_MS + 1, [true]);
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(f.stalledAt + PROBE_MS));
    expect(await f.item(f.a)).toMatchObject({ blocked_on: "none" });
    expect(await claimNext(f.store, f.clock, w1, ["triage", "implement", "review"])).toBeNull();
    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    expect(f.llm.requests).toHaveLength(1);
    expect(await f.store.getClaimPause("model_stall")).toBeNull();
  });

  it("a running run that never got output does not count: the global pause is set", async () => {
    const f = await stallBeside(null);
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(f.stalledAt + PROBE_MS));
  });

  it("a single silent running run sets the global pause, as when every run is silent", async () => {
    const f = await stalled();
    expect(await f.store.latestRunningOutput()).toBeNull();
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(f.stalledAt + PROBE_MS));
    expect(await f.item(f.a)).toMatchObject({ blocked_on: "none" });
  });
});

// A stalled run keeps the last TAIL_CHARS of its transcript as output_tail, run through the egress scan, so the
// next stall can be read (the 2026-11-19 resolve stalls). A tail the scan flags is null; the code stays agent_stalled.
describe("a stalled run's output tail", () => {
  const SILENCE = "no model output for stall_ms (300000 ms) with no tool call open";
  const transcript = `${"x".repeat(TAIL_CHARS)}{"type":"system","subtype":"task_started","description":"Run full test suite"}\n`;
  const flagging: EgressScanner = {
    scan: async (channel, text) => (text.includes("SECRETISH") ? { clean: false, findings: [{ rule: "test", channel }] } : { clean: true }),
  };
  const stalledRun = (t = transcript) => ({ status: "stalled" as const, output: null, error: SILENCE, transcript: t });

  it("keeps the transcript's last TAIL_CHARS characters", async () => {
    const f = await pipeline({ implement: () => stalledRun() });
    const a = await f.submit();
    await requestThenTick(f.store, f.clock, () => f.w1.tick());
    await f.controller.tickRuns();
    await requestThenTick(f.store, f.clock, () => f.w1.tick());
    const [run] = await f.runs(a, "implement");
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: AGENT_STALLED, detail: SILENCE, output_tail: transcript.slice(-TAIL_CHARS) });
  });

  it("is null when the egress scan flags it, and the run is still agent_stalled", async () => {
    const f = await pipeline({ implement: () => stalledRun(`${transcript}SECRETISH\n`), scanner: flagging });
    const a = await f.submit();
    await requestThenTick(f.store, f.clock, () => f.w1.tick());
    await f.controller.tickRuns();
    await requestThenTick(f.store, f.clock, () => f.w1.tick());
    const [run] = await f.runs(a, "implement");
    expect(run!.outcome).toMatchObject({ status: "failed", error_code: AGENT_STALLED, detail: SILENCE, output_tail: null });
  });

  /** A RUNNING item with PR 42 and one queued resolve run over a conflict in src/a.ts; its agent stalls with `t`. */
  async function resolveStall(t: string, scanner?: EgressScanner) {
    const f = await pipeline(scanner ? { scanner } : {});
    f.runner.script.resolve = () => stalledRun(t);
    Object.assign(f.sandbox, { mergeExit: 1, conflicts: ["src/a.ts"], resolveChanged: ["src/a.ts"] });
    f.sandbox.files["src/a.ts"] = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> origin/main\n";
    const { item } = await f.store.createWorkItem(issue(7), system);
    const moved = await f.store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "test_setup",
      patch: { stage: "RUNNING", change_ref: "42", allowed_paths: ["src/"] },
      enqueue: { kind: "resolve", idempotency_key: `${item.id}:resolve:l0:r1`, input: { notes: "" } },
    });
    if (!moved.ok) throw new Error("setup");
    await requestThenTick(f.store, f.clock, () => f.w1.tick());
    return (await f.runs(moved.item, "resolve"))[0]!;
  }

  it("in the resolve step: kept, scanned, and null when flagged", async () => {
    expect((await resolveStall(transcript)).outcome).toMatchObject({
      status: "failed", error_code: AGENT_STALLED, detail: SILENCE, output_tail: transcript.slice(-TAIL_CHARS),
    });
    expect((await resolveStall(`${transcript}SECRETISH\n`, flagging)).outcome).toMatchObject({
      status: "failed", error_code: AGENT_STALLED, detail: SILENCE, output_tail: null,
    });
  });
});

describe("who probes a due stall pause", () => {
  const controllerWith = (f: Awaited<ReturnType<typeof stalled>>, llm: ReturnType<typeof probeLLM>) =>
    new ControllerRole({ store: f.store, source: f.source, auth: new FakeAuth(), clock: f.clock, config: f.config, log: f.log, scanner: cleanScanner, llm });

  it("a controller that did not set the pause ends it once the first one stopped ticking", async () => {
    const f = await stalled([true]);
    const first = controllerWith(f, probeLLM([]));
    // The first controller ticks before the probe time, then stops (drained): it never ticks again.
    await first.tickModelProbe();
    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    expect(f.llm.requests).toHaveLength(1);
    expect(await f.store.getClaimPause("model_stall")).toBeNull();
    expect(await modelStallLine(f.store)).toBeNull();
  });

  it("two controllers that see the same due pause call the LLM once for that due time", async () => {
    const f = await stalled();
    const llm = probeLLM([false, false]);
    const [a, b] = [controllerWith(f, llm), controllerWith(f, llm)];
    f.clock.advance(PROBE_MS);
    await Promise.all([a.tickModelProbe(), b.tickModelProbe()]);
    expect(llm.requests).toHaveLength(1);
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(f.clock.now().getTime() + PROBE_MS));
    // The next due time is probed once more, by either.
    f.clock.advance(PROBE_MS);
    await Promise.all([b.tickModelProbe(), a.tickModelProbe()]);
    expect(llm.requests).toHaveLength(2);
  });

  it("an answered probe writes model_answered and a claim takes the queued retry at once", async () => {
    const f = await stalled([true]);
    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    const rows = (await f.store.listTableRows({ table: "worker_claim_pauses", limit: 200 }))!.rows;
    expect(rows.find((r) => r.name === "model_answered")).toBeDefined();
    // The stalled run's retry waits only for its backoff, shorter than the probe interval.
    const [, retry] = await f.runs(f.a, "implement");
    expect(retry!.not_before! <= f.clock.now().toISOString()).toBe(true);
    expect((await claimNext(f.store, f.clock, w1, ["implement"]))?.id).toBe(retry!.id);
  });

  it("with no LLM provider the pause ends at its probe time", async () => {
    const f = await stalled();
    f.clock.advance(PROBE_MS - 1);
    await f.controller.tickModelProbe();
    expect(await f.store.getClaimPause("model_stall")).toBe(iso(f.stalledAt + PROBE_MS));
    f.clock.advance(1);
    await f.controller.tickModelProbe();
    expect(await f.store.getClaimPause("model_stall")).toBeNull();
    await f.step();
    expect((await f.runs(f.a, "implement")).map((r) => r.status)).toEqual(["failed", "succeeded"]);
  });
});

describe("the stall pause line", () => {
  it("factory status and the dashboard show it during a pause, and not without one", async () => {
    const f = await stalled();
    const line = `agents paused: model not answering since ${localWithOffset(iso(f.stalledAt))}, next probe at ${localWithOffset(iso(f.stalledAt + PROBE_MS))}`;
    // factory status: local time with its offset, never an ISO instant
    expect(await modelStallLine(f.store)).toBe(line);
    expect(line).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    // the dashboard's health report (/api/health): the instants as fields, none in the sentence
    const health = new HealthMonitor(() => modelStallChecks(f.store), f.clock, 0);
    expect((await health.report(cleanScanner)).checks).toContainEqual({
      status: "fail", msg: "agents paused: model not answering", since: iso(f.stalledAt), next: iso(f.stalledAt + PROBE_MS),
    });

    f.clock.advance(PROBE_MS);
    await f.prober.tickModelProbe();
    expect(await modelStallLine(f.store)).toBeNull();
    expect((await health.report(cleanScanner)).checks.map((c) => c.msg).join("\n")).not.toContain("agents paused");
  });
});

describe("localWithOffset", () => {
  it("prints an instant as local `YYYY-MM-DD HH:MM +HH:MM`, the same minute as the instant", () => {
    const at = "2026-11-19T16:11:54.203Z";
    const out = localWithOffset(at);
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([+-]\d{2}:\d{2})$/.exec(out);
    expect(m).not.toBeNull();
    expect(Date.parse(`${m![1]}T${m![2]}:00${m![3]}`)).toBe(Date.parse("2026-11-19T16:11:00.000Z"));
    expect(localWithOffset("soon")).toBe("soon");
  });
});

describe("stall config", () => {
  it("stall_ms defaults to 300000, first_output_ms to 180000 and probe_interval_ms to 600000", () => {
    expect(stallConfig({})).toEqual({ stall_ms: 300_000, first_output_ms: 180_000, probe_interval_ms: 600_000, stall_minutes: 20 });
    expect(stallConfig({ stall_ms: 60_000, first_output_ms: 30_000, probe_interval_ms: 120_000 })).toEqual({ stall_ms: 60_000, first_output_ms: 30_000, probe_interval_ms: 120_000, stall_minutes: 20 });
  });

  it("a value that is not a positive integer fails at startup", () => {
    for (const bad of [0, -1, 1.5, "300000", null]) {
      expect(() => stallConfig({ stall_ms: bad as never })).toThrow(/stall_ms must be a positive integer/);
      expect(() => stallConfig({ probe_interval_ms: bad as never })).toThrow(/probe_interval_ms must be a positive integer/);
      expect(() => stallConfig({ first_output_ms: bad as never })).toThrow(/first_output_ms must be a positive integer/);
    }
  });
});

describe("stalls in a row on one item (decision of 2026-11-23)", () => {
  /** A pipeline whose implement runs follow `script` (then succeed), with room for many restarts; `a` submitted and triaged. */
  async function scripted(script: ("stall" | "timeout")[]) {
    const f = await pipeline({
      implement: () => {
        const next = script.shift();
        if (next === "stall") return { status: "stalled", output: null, error: "silent" };
        if (next === "timeout") return { status: "timed_out", output: null, error: "run timed out" };
        return { output: { summary: "s", next_steps: "n" } };
      },
      config: { max_restart: 10 },
    });
    const llm = probeLLM([]);
    const prober = new ControllerRole({ store: f.store, source: f.source, auth: new FakeAuth(), clock: f.clock, config: f.config, log: f.log, scanner: cleanScanner, llm });
    const a = await f.submit();
    await requestThenTick(f.store, f.clock, () => f.w1.tick()); // triage
    await f.controller.tickRuns();
    /** Runs the next queued implement run: past its backoff and the stall pause, then applied. */
    const next = async () => {
      const queued = (await f.runs(a, "implement")).find((r) => r.status === "queued");
      if (queued?.not_before && queued.not_before > f.clock.now().toISOString()) f.clock.set(queued.not_before);
      f.clock.advance(PROBE_MS);
      await prober.tickModelProbe();
      await requestThenTick(f.store, f.clock, () => f.w1.tick());
      await f.controller.tickRuns();
    };
    return { ...f, a, next, prober };
  }
  const reasons = async (f: Awaited<ReturnType<typeof scripted>>) => (await f.store.listStateChanges(f.a.id)).map((c) => c.reason);

  it("3 stalls in a row on one item hold that item with recurring_failure; its retry waits for /retry", async () => {
    const f = await scripted(["stall", "stall", "stall"]);
    await f.next();
    await f.next();
    expect(await f.item(f.a)).toMatchObject({ blocked_on: "none" });
    await f.next();
    const runs = await f.runs(f.a, "implement");
    expect(runs.map((r) => r.status)).toEqual(["failed", "failed", "failed", "queued"]);
    expect(await f.item(f.a)).toMatchObject({ stage: "RUNNING", blocked_on: "human", blocked_reason: RECURRING_FAILURE, restart_count: 3 });
    const hold = (await f.store.listStateChanges(f.a.id)).at(-1)!;
    expect(hold).toMatchObject({ reason: RECURRING_FAILURE, detail: { run_id: runs[2]!.id, failure: "infra", stall_streak: 3 } });
    expect(hold.detail).not.toHaveProperty("pattern_key");
    // The retry is queued with its backoff, but not claimed while the item is held, and no release lifts it.
    expect(runs[3]!.not_before).toBe(iso(Date.parse(runs[2]!.finished_at!) + retryDelayMs(3, f.config.retry_base_ms, f.config.retry_max_ms)));
    f.clock.advance(3_600_000);
    await f.controller.tickAlarms();
    expect(await f.item(f.a)).toMatchObject({ blocked_reason: RECURRING_FAILURE });
    expect(await claimNext(f.store, f.clock, w1, ["implement"])).toBeNull();

    // /retry lifts the hold and the queued retry runs once the stall pause ended.
    await f.prober.tickModelProbe();
    const held = await f.item(f.a);
    await f.store.transition({ id: held.id, expected_version: held.version, actor: system, reason: "retry_requested", patch: { blocked_on: "none", blocked_reason: null } });
    await f.step();
    expect((await f.runs(f.a, "implement")).map((r) => r.status)).toEqual(["failed", "failed", "failed", "succeeded"]);
  });

  it("a stall after another failure resets the streak: the hold needs three stalls in a row", async () => {
    const f = await scripted(["stall", "stall", "timeout", "stall", "stall", "stall"]);
    for (let i = 0; i < 5; i++) await f.next();
    expect(await f.item(f.a)).toMatchObject({ blocked_on: "none" });
    expect(await reasons(f)).not.toContain(RECURRING_FAILURE);
    await f.next();
    expect(await f.item(f.a)).toMatchObject({ blocked_on: "human", blocked_reason: RECURRING_FAILURE });
  });
});
