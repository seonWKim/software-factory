import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { SqlFactoryStore } from "../../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../../src/impl/store/sqlite/sqlite-driver.js";

// Projects are keyed by GitHub's repository node ID (design 2026-11-01): `github:github.com:<node id>`, with
// `github.com/owner/name` only as a label refreshed from GitHub at startup.

export const NODE_ID = "R_kgDOrepo1";
export const KEY = `github:github.com:${NODE_ID}`;

/** A store over a driver the test can also query directly, to see the rows as written. */
export async function rawStore(clock = new FakeClock()) {
  const driver = new SqliteDriver(":memory:");
  const store = new SqlFactoryStore(driver, clock);
  await store.migrate();
  const projects = async () => [
    ...(await driver.all("SELECT project FROM controller_work_items")).map((r) => String(r.project)),
    ...(await driver.all("SELECT project FROM controller_unreviewed_merges")).map((r) => String(r.project)),
  ];
  return { driver, store, clock, projects };
}
