// GET /api/health on a bare deps object (no serveStored, as tests build it): a 60-second limit with one shared
// in-flight run. The UI server's read never runs the checks: tests/ui-background-refresh.test.ts.

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import type { Check } from "../src/setup.js";
import { HEALTH_MIN_INTERVAL_MS, HealthMonitor } from "../src/ui/health.js";
import type { UiDeps } from "../src/ui/server.js";
import { get } from "./helpers/git-fixture.js";

afterEach(() => {  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("health: at most one run per 60 seconds per UI process", () => {
  /** A run function that counts calls and finishes when `release` is called. */
  function gated() {
    let n = 0;
    let release: () => void = () => undefined;
    const run = async (): Promise<Check[]> => {
      n++;
      await new Promise<void>((r) => (release = r));
      return [{ ok: true, msg: `run ${n}` }];
    };
    return { run, count: () => n, release: () => release() };
  }

  async function page(run: () => Promise<Check[]>) {
    const clock = new FakeClock();
    const store = new SqlFactoryStore(new SqliteDriver(":memory:"), clock);
    await store.migrate();
    const d: UiDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 60_000, health: new HealthMonitor(run, clock) };
    return { port: d, clock };
  }

  it("repeated API requests share one run per 60 s", async () => {
    let n = 0;
    const { port, clock } = await page(async () => [{ ok: true, msg: `run ${++n}` }]);
    await get(port, "/api/health");
    await get(port, "/api/health");
    expect(n).toBe(1);

    clock.advance(HEALTH_MIN_INTERVAL_MS - 1);
    expect(JSON.parse((await get(port, "/api/health")).body).checks).toEqual([{ status: "ok", msg: "run 1" }]);
    expect(n).toBe(1);

    clock.advance(1);
    expect(JSON.parse((await get(port, "/api/health")).body).checks).toEqual([{ status: "ok", msg: "run 2" }]);
    expect(n).toBe(2);
  });

  it("requests that arrive during a run wait for it and start no other", async () => {
    const g = gated();
    const { port, clock } = await page(g.run);
    const pending = [get(port, "/api/health"), get(port, "/api/health")];
    await vi.waitFor(() => expect(g.count()).toBe(1));
    clock.advance(2 * HEALTH_MIN_INTERVAL_MS); // even past the limit, a running check is shared
    pending.push(get(port, "/api/health"));
    await new Promise((r) => setTimeout(r, 20));
    expect(g.count()).toBe(1);
    g.release();
    const results = await Promise.all(pending);
    expect(g.count()).toBe(1);
    for (const r of results) expect(r.body).toContain("run 1");
  });

  it("a run that throws shows one FAIL and still counts toward the limit", async () => {
    let n = 0;
    const { port } = await page(async () => {
      n++;
      throw new Error("GitHub GET /labels → 500");
    });
    const report = JSON.parse((await get(port, "/api/health")).body) as { checks: unknown[] };
    expect(report.checks).toEqual([{ status: "fail", msg: "health checks could not finish: GitHub GET /labels → 500" }]);
    await get(port, "/api/health");
    expect(n).toBe(1);
  });
});
