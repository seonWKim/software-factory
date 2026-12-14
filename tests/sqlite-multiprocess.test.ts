import { execFileSync, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { SystemClock } from "../src/impl/clock/system-clock.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import { request } from "./helpers/bus-claim.js";
import { issue, system } from "./helpers/store.js";
import { TSC_JS } from "./helpers/toolchain.js";
import { tempDir } from "./helpers/temp-dir.js";

// Several OS processes on one SQLite file: the single-node shape of "N workers, pull-based claims".
// Children import the compiled store, so this builds first.

const ROOT = resolve(import.meta.dirname, "..");
const PROCESSES = 4;
const RUNS = 40;

const child = (dist: string, db: string) => `
  const { SqlFactoryStore } = await import(${JSON.stringify(pathToFileURL(join(dist, "impl/store/sql/sql-factory-store.js")).href)});
  const { SqliteDriver } = await import(${JSON.stringify(pathToFileURL(join(dist, "impl/store/sqlite/sqlite-driver.js")).href)});
  const { SystemClock } = await import(${JSON.stringify(pathToFileURL(join(dist, "impl/clock/system-clock.js")).href)});
  const { BusClaim } = await import(${JSON.stringify(pathToFileURL(join(dist, "worker/claim.js")).href)});
  const store = new SqlFactoryStore(new SqliteDriver(${JSON.stringify(db)}), new SystemClock());
  const bus = new BusClaim({ db: store.db, id: "p" + process.pid, clock: new SystemClock(), getRun: (id) => store.getRun(id) });
  const claimed = [];
  for (;;) {
    const run = await bus.claim({ kinds: ["triage"], lease_ms: 60000, workers: ${RUNS} });
    if (!run) break;
    claimed.push(run.id);
    await store.completeRun(run.id, run.lease.token, { status: "succeeded", summary: "", data: {} });
  }
  process.stdout.write(JSON.stringify(claimed));
`;

function runChild(code: string): Promise<string[]> {
  return new Promise((ok, fail) => {
    const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", code]);
    let out = "";
    let err = "";
    p.stdout.on("data", (d: Buffer) => (out += d));
    p.stderr.on("data", (d: Buffer) => (err += d));
    p.on("close", (c) => (c === 0 ? ok(JSON.parse(out) as string[]) : fail(new Error(err))));
  });
}

// Real git or child-process work per test: fast alone, slower under a full parallel run. Above the global 5 s
// testTimeout (vitest.config.ts, unchanged) so host load does not fail them.
describe("SqlFactoryStore on SQLite across processes", { timeout: 30_000 }, () => {
  let dist: string;
  beforeAll(() => {
    dist = tempDir("sf-dist-");
    execFileSync(process.execPath, [TSC_JS, "-p", join(ROOT, "tsconfig.json"), "--outDir", dist]);
  }, 60_000);

  it("every run is claimed exactly once", async () => {
    const db = join(tempDir("sf-mp-"), "factory.db");
    const clock = new SystemClock();
    const store = new SqlFactoryStore(new SqliteDriver(db), clock);
    await store.migrate();
    for (let i = 0; i < RUNS; i++) {
      const { item } = await store.createWorkItem(issue(i), system, { enqueue: { kind: "triage", idempotency_key: `k${i}` } });
      await request(store, clock, (await store.listRuns(item.id))[0]!);
    }

    const results = await Promise.all(Array.from({ length: PROCESSES }, () => runChild(child(dist, db))));
    const all = results.flat();
    expect(all).toHaveLength(RUNS);
    expect(new Set(all).size).toBe(RUNS);
    expect(await store.listUnacknowledgedRuns(RUNS + 1)).toHaveLength(RUNS);
    await store.close();
  }, 60_000);
});
