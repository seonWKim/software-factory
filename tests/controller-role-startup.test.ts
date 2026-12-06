import { describe, expect, it } from "vitest";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { forgetOnFailure } from "../src/state/index.js";
import type { SqlDriver } from "../src/state/index.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// The controller role's startup checks and caches (runtime review L2, L3).

describe("a failed build or discovery", () => {
  it("is not cached: the next call tries again", async () => {
    let cached: Promise<number> | null = null;
    let calls = 0;
    const load = () => (cached ??= forgetOnFailure((calls++ === 0 ? Promise.reject(new Error("transient")) : Promise.resolve(7)), () => (cached = null)));
    await expect(load()).rejects.toThrow("transient");
    await expect(load()).resolves.toBe(7);
    expect(calls).toBe(2);
  });

  it("the controller role builds its wiring again after a transient store error", async () => {
    const { store, clock } = await newStore();
    const db = (store as unknown as { db: SqlDriver }).db;
    const all = db.all.bind(db);
    let failures = 1;
    db.all = async (sql, params) => {
      if (failures > 0 && sql.includes("bus_topics")) {
        failures--;
        throw new Error("connection lost");
      }
      return all(sql, params);
    };
    const c = new ControllerRole({ store, auth: new FakeAuth(), clock, config, log: silent, scanner: cleanScanner });
    await expect(c.tickOutbox()).rejects.toThrow("connection lost");
    await expect(c.tickOutbox()).resolves.toBeUndefined();
  });
});
