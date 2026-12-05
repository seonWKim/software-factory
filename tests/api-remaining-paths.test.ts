// Shared checks of the API registry: the unregistered list is empty, and api.ts answers through the registry.
// The per-route declaration checks are in api-remaining-paths-workspace.test.ts and api-remaining-paths-reads.test.ts.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { CEILING, UNREGISTERED } from "../src/api/unregistered.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { UiDeps } from "../src/ui/deps.js";
import { HealthMonitor } from "../src/ui/health.js";
import { readApi } from "../src/ui/read-routes.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

describe("the remaining paths", () => {
  it("leave the unregistered list empty with a ceiling of 0", () => {
    expect(UNREGISTERED).toEqual([]);
    expect(CEILING).toBe(0);
  });

  it("read a path's :name segment as a required input field", () => {
    for (const c of REGISTRY.capabilities.filter((x) => x.path.includes("/:"))) {
      for (const name of c.path.split("/").filter((s) => s.startsWith(":")).map((s) => s.slice(1))) expect(c.input.fields[name]?.optional, `${c.id} :${name}`).toBeUndefined();
    }
  });

  it("answer api.ts's paths through the registry with the handler's own answer", async () => {
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    const deps: UiDeps = { store, scanner: cleanScanner, clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock) };
    const get = (path: string) => readApi(deps, new URL(`http://127.0.0.1${path}`), { method: "GET", url: path, host: "127.0.0.1" });
    expect(await get("/api/v1/queue")).toMatchObject({ status: 200, value: { queue: [] } });
    expect(await get("/api/v1/workers")).toMatchObject({ status: 200, value: { workers: [] } });
    expect(await get("/api/v1/items/it_none")).toEqual({ status: 404, value: { error: "No such work item." } });
    expect(await get("/api/v1/failures?window=bad")).toMatchObject({ status: 400 });
    expect(await get("/api/v1/routines")).toEqual({ status: 404, value: { error: "Not found." } });
  });
});
