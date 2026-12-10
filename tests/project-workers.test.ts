import { describe, expect, it } from "vitest";
import { LiveSettings, baseFromConfig, parseSettable } from "../src/core/settings.js";
import type { SettingOverride } from "../src/interfaces/factory-store.js";
import type { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { PROJECT_SETTABLE_KEYS, SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import type { Run, RunKind, Timestamp, WorkItemId } from "../src/shared/types.js";
import { claimer, request, setup, unacked } from "./helpers/bus-claim.js";
import { config, silent } from "./helpers/fakes/config.js";
import { OTHER_PROJECT_KEY, PROJECT_KEY, issue, system, w1 } from "./helpers/store.js";
import type { FakeClock } from "../src/impl/clock/fake-clock.js";

// The per-project cap (design 05-dependencies, Parallel workers): `project_workers` limits the runs of one project that
// hold a worker, in the run scheduler plan, the bus claim lease and the legacy claimRun, with `workers` the total.

const A = PROJECT_KEY, B = OTHER_PROJECT_KEY;
const cap = (m: Record<string, number>) => (p: string) => m[p] ?? null;

/** Item `n` of `project` with one queued run. */
async function queuedIn(store: SqlFactoryStore, clock: FakeClock, n: number, project: string, kind: RunKind = "triage"): Promise<Run> {
  const { item } = await store.createWorkItem({ ...issue(n), project }, system);
  await store.transition({ id: item.id, expected_version: 1, patch: { stage: "RUNNING" }, actor: system, reason: "x" });
  await store.transition({ id: item.id, expected_version: 2, patch: {}, actor: system, reason: "x", enqueue: { kind, idempotency_key: `${n}:${kind}` } });
  clock.advance(1_000);
  return (await store.listRuns(item.id as WorkItemId))[0]!;
}

const plan = async (store: SqlFactoryStore, project_workers?: (p: string) => number | null) =>
  (await store.planRunRequests({ workers: 5, ...(project_workers ? { project_workers } : {}) })).request.map((r) => r.run.id);

describe("project_workers: legacy claimRun", () => {
  it("holds a project at its cap while another project takes the free worker", async () => {
    const { store, clock } = await setup();
    const a = [await queuedIn(store, clock, 1, A), await queuedIn(store, clock, 2, A), await queuedIn(store, clock, 3, A)];
    const b = await queuedIn(store, clock, 4, B);
    const input = { worker_id: w1, kinds: ["triage"] as RunKind[], lease_ms: 60_000, workers: { count: 5, project: cap({ [A]: 2 }) } };
    expect((await store.claimRun(input))?.id).toBe(a[0]!.id);
    expect((await store.claimRun(input))?.id).toBe(a[1]!.id);
    expect((await store.claimRun(input))?.id).toBe(b.id); // A is at 2: its third run waits, B's takes the worker
    expect(await store.claimRun(input)).toBeNull();
  });

  it("with no project cap behaves as before", async () => {
    const { store, clock } = await setup();
    for (let n = 1; n <= 3; n++) await queuedIn(store, clock, n, A);
    const input = { worker_id: w1, kinds: ["triage"] as RunKind[], lease_ms: 60_000, workers: { count: 5 } };
    for (let i = 0; i < 3; i++) expect(await store.claimRun(input)).not.toBeNull();
  });
});

describe("project_workers: run scheduler plan", () => {
  it("requests no run of a project at its cap, and its running count frees a slot", async () => {
    const { store, clock } = await setup();
    const a = [await queuedIn(store, clock, 1, A), await queuedIn(store, clock, 2, A), await queuedIn(store, clock, 3, A)];
    const b = await queuedIn(store, clock, 4, B);
    expect(await plan(store)).toEqual([a[0]!.id, a[1]!.id, a[2]!.id, b.id]); // no cap: as today
    const caps = cap({ [A]: 2 });
    const first = await plan(store, caps);
    expect(first).toEqual([a[0]!.id, a[1]!.id, b.id]);
    for (const r of (await store.planRunRequests({ workers: 5, project_workers: caps })).request) await store.recordRunRequest({ run_id: r.run.id, attempt: r.run.attempt });
    expect(await plan(store, caps)).toEqual([]); // the live requests count toward A's cap
    const claimed = await store.claimRun({ worker_id: w1, kinds: ["triage"], lease_ms: 60_000, workers: { count: 5 } });
    expect(claimed?.id).toBe(a[0]!.id);
    expect(await plan(store, caps)).toEqual([]); // running or requested, A still holds 2
    await store.withdrawRunRequest({ run_id: a[1]!.id, attempt: a[1]!.attempt });
    expect(await plan(store, caps)).toEqual([a[1]!.id]); // a slot of A freed: its next run in claim order is requested
  });
});

describe("project_workers: bus claim lease", () => {
  it("leaves a request of a project at its cap unacked, in the lease's transaction", async () => {
    const { store, clock } = await setup();
    const a = [await queuedIn(store, clock, 1, A), await queuedIn(store, clock, 2, A), await queuedIn(store, clock, 3, A)];
    const c = claimer(store, clock, "w1");
    const take = () => c.claim({ kinds: ["triage"], lease_ms: 60_000, workers: 5, project_workers: cap({ [A]: 2 }) });
    for (const r of a) await request(store, clock, r); // the scheduler asked for all three (no cap then)
    expect((await take())?.status).toBe("running");
    expect((await take())?.status).toBe("running");
    expect(await take()).toBeNull(); // the third is refused at the lease and left unacked
    expect((await store.getRun(a[2]!.id))?.status).toBe("queued");
    expect(await unacked(store)).toBe(1); // left for the bus to hand out again once a project slot frees
  });
});

describe("project_workers: the setting", () => {
  it("is a project setting, refusing 0 and non-integers, taking null to switch it off", () => {
    expect(SETTABLE_KEYS).toContain("project_workers");
    expect(PROJECT_SETTABLE_KEYS).toContain("project_workers");
    expect(parseSettable("project_workers", 2)).toBe(2);
    expect(parseSettable("project_workers", null)).toBeNull();
    for (const bad of [0, 1.5, -1, "2"]) expect(() => parseSettable("project_workers", bad)).toThrow(/positive integer/);
  });

  it("reads through LiveSettings, held to workers, null when unset", async () => {
    const rows: SettingOverride[] = [
      { key: "workers", project: "", value: "5", set_by: "local:t", set_at: "2026-12-06T10:00:00Z" as Timestamp },
      { key: "project_workers", project: A, value: "2", set_by: "local:t", set_at: "2026-12-06T10:00:00Z" as Timestamp },
      { key: "project_workers", project: B, value: "9", set_by: "local:t", set_at: "2026-12-06T10:00:00Z" as Timestamp },
    ];
    const cfg = { ...config, max_workers: 5 };
    const live = new LiveSettings({ config: cfg, base: baseFromConfig(cfg), source: { listSettingOverrides: async () => rows } as never, log: silent });
    await live.refresh();
    expect(live.workers()).toBe(5);
    expect(live.projectWorkers(A)).toBe(2);
    expect(live.projectWorkers(B)).toBe(5); // above workers counts as workers
    expect(live.projectWorkers("github:github.com:R_kgDOrepo3")).toBeNull();
  });
});
