// The API registry's architecture checks (design 09-api-registry): the schedules and items routes are capabilities the
// registry answers, with no hand-wired entry left; the pages call the generated client; and the headless-first rule is
// stated. The declaration checks are in api-declarations.test.ts, the ratchet in api-ratchet.test.ts.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { registryReads, registryWrites } from "../src/api/registry.js";
import { ITEM_ROW } from "../src/api/schemas/items.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { UiDeps } from "../src/ui/deps.js";
import { HealthMonitor } from "../src/ui/health.js";
import { readApi } from "../src/ui/read-routes.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { issue, newStore, system } from "./helpers/store.js";
import { MOVED_READS, MOVED_WRITES, code, read } from "./helpers/api-architecture.js";

describe("the schedules and items routes", () => {
  it("are declared in src/api/capabilities/, reads with permission read and writes with permission owner, and the registry answers them", () => {
    for (const path of MOVED_READS) {
      expect(REGISTRY.capabilities.find((c) => c.path === path), path).toMatchObject({ method: "GET", permission: "read" });
      expect(registryReads(REGISTRY, path), path).toBe(true);
    }
    // schedules.pause and schedules.resume are removed: schedules.enable is the on/off write (design 08-schedules-manage).
    for (const path of [...MOVED_WRITES.filter((p) => !/\/(pause|resume)$/.test(p)), "/api/v1/schedules/enable"]) {
      expect(REGISTRY.capabilities.find((c) => c.path === path), path).toMatchObject({ method: "POST", permission: "owner", id: `schedules.${path.split("/").pop()}` });
      expect(registryWrites(REGISTRY, path), path).toBe(true);
    }
    expect(REGISTRY.capabilities.map((c) => c.id)).toEqual(expect.arrayContaining(["items.list", "schedules.list", "schedules.runs", "schedules.suggestions"]));
  });

  it("type the items list's tier as an integer or null", () => {
    const tier = ITEM_ROW.fields.tier!;
    expect(tier.parse(2)).toMatchObject({ ok: true });
    expect(tier.parse(null)).toMatchObject({ ok: true });
    expect(tier.parse("2")).toMatchObject({ ok: false });
  });

  it("answer a list with a tier with 200 through the registry", async () => {
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    const item = (await store.createWorkItem(issue(1), system)).item;
    const t = await store.transition({ id: item.id, expected_version: item.version, patch: { tier: 2 }, actor: system, reason: "x" });
    expect(t.ok).toBe(true);
    const deps: UiDeps = { store, scanner: cleanScanner, clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock) };
    const r = await readApi(deps, new URL("http://127.0.0.1/api/v1/items"), { method: "GET", url: "/api/v1/items", host: "127.0.0.1" });
    expect(r.status).toBe(200);
    expect((r.value as { items: { id: string; tier: unknown }[] }).items).toContainEqual(expect.objectContaining({ id: item.id, tier: 2 }));
  });
});

describe("the schedules and items pages", () => {
  const calls = (file: string) => [...(code(read(file)).match(/import\s*\{([^}]*)\}\s*from\s*"\.\/generated\.js"/)?.[1] ?? "").matchAll(/\w+/g)].map((m) => m[0]);

  it("call the generated typed client: the schedule reads and writes and the items list", () => {
    expect(calls("web/src/api/schedules.ts")).toEqual(expect.arrayContaining([
      "schedulesList", "schedulesRuns", "schedulesSuggestions", "schedulesAdd", "schedulesEdit", "schedulesEnable",
      "schedulesRun", "schedulesDelete", "schedulesDraft", "schedulesImprove",
    ]));
    expect(calls("web/src/api/items.ts")).toContain("itemsList");
  });
});

describe("the headless-first rule", () => {
  const RULE_START = "Headless first: a feature is declared as an API capability first";
  const RULE_GAPS = "and the dashboard, chat and CLI call that API. Page-only or CLI-only behaviour and hand-written routes count as gaps.";

  it("is stated in AGENTS.md, which flags a page-only feature as a gap", () => {
    const rule = read("AGENTS.md").split("\n").find((line) => line.includes(RULE_START));
    expect(rule).toBeDefined();
    expect(rule).toContain(RULE_GAPS);
  });

  it("is not stated in the generic prompts/triage.md, which sends triage to the repository's agent instructions instead", () => {
    const prompt = read("prompts/triage.md");
    expect(prompt).not.toContain("Headless first:");
    expect(prompt).toContain("Check the design against the principles in the repository's agent instructions (AGENTS.md or CLAUDE.md)");
  });
});
