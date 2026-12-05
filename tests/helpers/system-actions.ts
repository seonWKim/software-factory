// Shared setup for the ui-system-actions*.test.ts files: a real store behind a Proxy, the overview call, and its types.

import { expect } from "vitest";
import type { ClaimDecision, WorkItemId } from "../../src/shared/types.js";
import type { FactoryStore, SchemaVersion } from "../../src/interfaces/factory-store.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import type { Check } from "../../src/setup.js";
import { HealthMonitor } from "../../src/ui/health.js";
import type { FactoryStatus } from "../../src/ui/factory-status.js";
import { type ApiDeps, respond } from "../../src/ui/server.js";
import { LastChecks } from "../../src/ui/system-actions.js";
import { newStore } from "./store.js";

export const REV_A = "a".repeat(40);
export const REV_B = "b".repeat(40);

export interface Action {
  code: string; text: string; command: string; until: string | null; work_item_id: string | null; pause?: string;
  pattern?: string; error_code?: string; failing_tests?: string[]; output_tail?: string | null; detail?: string | null;
  chat_check?: { day: string; passed: number; total: number; bar: number; top_failure?: { reason: string; count: number } };
}
export interface Overview { needs_you: number; unpushed_merges: number; system_actions: Action[]; server_rev: string | null; github_token_days: number | "unknown" | null }

/** A real store behind a Proxy: `schemaVersion` and `listClaimDecisions` answer from the test. */
export async function setup(opts: { backlogs?: { base_ref: string; waiting: number; conflicts: string[] | null }[]; version?: SchemaVersion | Error; checks?: Check[]; revision?: string | null; factory?: FactoryStatus | null } = {}) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const decisions = new Map<string, ClaimDecision[]>();
  const proxied = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "schemaVersion" && opts.version) {
        return async () => {
          if (opts.version instanceof Error) throw opts.version;
          return opts.version;
        };
      }
      if (prop === "listBasePushBacklogs" && opts.backlogs) return async () => opts.backlogs;
      if (prop === "listClaimDecisions") return async (id: WorkItemId) => decisions.get(id) ?? [];
      const v = Reflect.get(target, prop, receiver) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as FactoryStore;
  const lastChecks = new LastChecks();
  let runs = 0;
  const health = new HealthMonitor(lastChecks.wrap(async () => {
    runs++;
    return opts.checks ?? [];
  }), clock);
  const d: ApiDeps = {
    store: proxied,
    scanner: new PatternEgressScanner(async () => []),
    clock,
    lease_ms: 60_000,
    health,
    lastChecks,
    revision: opts.revision ?? null,
    ...(opts.factory !== undefined ? { factoryStatus: async () => opts.factory ?? null } : {}),
  };
  const overview = async (query = "") => {
    const r = await respond(d, { method: "GET", url: `/api/v1/overview${query}`, host: "127.0.0.1:4310" });
    expect(r.status).toBe(200);
    return JSON.parse(r.body) as Overview;
  };
  return { d, store, clock, decisions, overview, health, runs: () => runs };
}

export const codes = (o: Overview) => o.system_actions.map((a) => a.code);
