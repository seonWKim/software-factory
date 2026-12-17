import { MAX_ORDINARY_GRANT } from "../../src/core/auto-grant.js";
import { SETTABLE_DEFAULTS, LiveSettings, baseFromConfig } from "../../src/core/settings.js";
import type { Sandbox } from "../../src/shared/sandbox.js";
import type { Run, Tier, WorkerId, WorkItem } from "../../src/shared/types.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { Worker } from "../../src/worker/index.js";
import { newStore } from "./store.js";
import { FakeAuth, FakeRunner, FakeSandbox, MemoryStorage } from "./fakes/runner.js";
import { FakeBroker } from "./fakes/broker.js";
import { FakeForge } from "./fakes/forge.js";
import { FakeSource } from "./fakes/source.js";
import { issueRef, prompts, recordingLog, silent, triageSpec, alice, config } from "./fakes/config.js";
import { requestThenTick } from "./request-then-tick.js";

/** The default test_globs, as the settings catalog gives them. */
export const DEFAULT_TEST_GLOBS = SETTABLE_DEFAULTS.test_globs as string[];
export const TESTS = ["tests/ui-link-style.test.tsx", "tests/ui-thread.test.tsx"];
/** A ratchet list: always covered, whatever allowed_paths says (isCovered). */
export const RATCHET = "tests/architecture/known-violations/no-clock.json";
/** One more ordinary file than the grant takes. */
export const MANY = Array.from({ length: MAX_ORDINARY_GRANT + 1 }, (_, i) => `src/ui/part-${i}.ts`);
export const askFor = (paths: readonly string[]) => ({ output: { needs_human: { reason: "A test outside the allowed paths breaks.", question: "Allow it?", paths } } });
export const done = { output: { summary: "s", next_steps: "n" } };
export const pass = { output: { verdict: "pass", tier: 2, findings: [], summary: "s" } };

/** `tier`: the item's tier from triage (default the spec's); `files`: the base branch's files the controller reads (the gate grant's annotation check). */
export type FactoryOpts = { tier?: Tier; files?: Record<string, string> };

export async function factory(implement: (n: number) => object, opts: FactoryOpts = {}) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const source = new FakeSource();
  const broker = new FakeBroker();
  const scanner = new PatternEgressScanner(async () => []);
  const log = recordingLog();
  let calls = 0;
  const runner = new FakeRunner({ triage: () => ({ output: { ...triageSpec, ...(opts.tier ? { tier: opts.tier } : {}) } }), implement: () => implement(++calls), review: () => pass });
  const files = opts.files;
  const sandbox = files && ({ readLocalFile: async ({ path }: { path: string }) => (path in files ? { commit: "base", text: files[path]! } : null) } as unknown as Sandbox);
  /** A controller process on the shared store: a restart or another worker builds a new one. */
  const controller = () => new ControllerRole({
    store, source, forge: new FakeForge(null, broker.calls), auth: new FakeAuth(), clock, config, log, scanner, ...(sandbox ? { sandbox } : {}),
    settings: new LiveSettings({ config, base: baseFromConfig(config), source: store }),
  });
  let c = controller();
  const worker = new Worker({
    id: "w1" as WorkerId, store, sandbox: new FakeSandbox(), runner, broker, storage: new MemoryStorage(), clock, config, prompts, log: silent, scanner,
    toolEnv: { PATH: "/usr/bin" }, awake: new NoKeepAwake(),
  });
  const step = async () => {
    await c.tickIntake();
    while (await requestThenTick(store, clock, () => worker.tick())) await c.tickRuns();
    await c.tickRuns();
  };
  const src = issueRef(1);
  const item = async () => (await store.getWorkItemBySource("github_issue", src.id))!;
  /** Through triage to the spec's `/approve`: the implement run is queued, not run yet. */
  const approve = async (): Promise<WorkItem> => {
    source.queue.push({ kind: "item_requested", source: src, requester: alice, title: "t", body: "b" });
    await step();
    source.queue.push({ kind: "spec_approved", source: src, comment_id: "9001", approver: alice });
    await c.tickIntake();
    return item();
  };
  const runs = async (kind: Run["kind"]) => (await store.listRuns((await item()).id)).filter((r) => r.kind === kind);
  const changes = async () => store.listStateChanges((await item()).id);
  const grants = async () => (await changes()).filter((ch) => ch.reason === "retry_requested");
  const comments = (key: string) => source.comments.filter((m) => m.marker.startsWith(`<!-- factory:${key}:`));
  const bodies = () => source.comments.map((m) => m.body);
  return {
    store, clock, log, step, approve, item, runs, changes, grants, comments, bodies, worker, controller,
    get c() { return c; },
    restart: () => { c = controller(); },
    calls: () => calls,
  };
}
