// The health path makes no store call, and schemaVersion creates nothing.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import { doctorChecks } from "../src/setup.js";
import { BACKENDS } from "./helpers/store.js";
import { get, setupDoctor, uiFor } from "./helpers/git-fixture.js";

afterEach(() => {  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("health: the store is not touched", () => {
  it("doctor and the health API make no store call: no migrate(), no write, no read", async () => {
    const { loaded, storeCalls } = await setupDoctor();
    const { port } = await uiFor(loaded);
    await get(port, "/api/health");
    await doctorChecks(loaded);
    expect(storeCalls).toEqual([]);
  });

  it("SqlFactoryStore.schemaVersion on an unmigrated SQLite file creates nothing", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "sf-health-db-")), "f.db");
    const driver = new SqliteDriver(path);
    const store = new SqlFactoryStore(driver, new FakeClock());
    const v = await store.schemaVersion();
    expect(v.applied).toBe(0);
    expect(v.latest).toBeGreaterThan(0);
    expect(await driver.all("SELECT name FROM sqlite_master")).toEqual([]);
    await store.close();
  });

  for (const b of BACKENDS) {
    it(`${b.name}: schemaVersion after migrate() reports the latest version`, async () => {
      const { store } = await b.make();
      const v = await store.schemaVersion();
      expect(v.applied).toBe(v.latest);
      expect(v.latest).toBeGreaterThan(0);
    });
  }
});
