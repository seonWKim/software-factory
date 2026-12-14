import { expect } from "vitest";
import type { UserId } from "../../src/shared/types.js";
import { REGISTRY } from "../../src/api/index.js";
import { callWrite } from "../../src/api/registry.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import type { AutomationStep } from "../../src/shared/step-browser.js";
import type { MigrationDb, SqlDriver } from "../../src/state/index.js";
import { PENDING_RUN_PATH } from "../../src/ui/activity-ingest.js";
import { type ServerDeps, respond } from "../../src/ui/server.js";
import { cleanScanner } from "./fakes/config.js";
import { newStore } from "./store.js";

// Shared setup for the pending automation run tests (phase 1 of 2 of local-task-tk_a3f9780f): one
// controller_automation_pending_runs row per confirmed run.

export const ID = "20261205T1001-state-automation-pending-runs";
export const TABLE = "controller_automation_pending_runs";
export const OWNER = "local:owner" as UserId;
export const STEPS: AutomationStep[] = [{ action: "click", role: "button", name: "Deploy", url: "https://ci.example.com/build" }];
export const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

export async function setup() {
  const { store, clock } = await newStore(new FakeClock("2026-12-05T10:00:00.000Z"));
  const d = { store, scanner: cleanScanner, clock, activity: { source: "browser", skip_hosts: [], allow_hosts: [] } } as unknown as ServerDeps;
  return { store, clock, d };
}

export const poll = (d: ServerDeps, body: unknown, host = "127.0.0.1:4310") =>
  respond(d, { method: "POST", url: PENDING_RUN_PATH, host, contentType: "application/json", body: JSON.stringify(body) });

export async function pair(d: ServerDeps): Promise<string> {
  const r = await callWrite(REGISTRY, d, "day.pair", {}, OWNER);
  expect(r.status).toBe(200);
  return (r.value as { token: string }).token;
}
