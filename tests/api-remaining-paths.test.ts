// Phase 4 of 4 of the API registry's declarations (design 09-api-registry): the calendar, projects, files, rules, proposals,
// pauses, spend, workers, runs, overview and remaining paths are capabilities, and the unregistered list is empty.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { CEILING, UNREGISTERED } from "../src/api/unregistered.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { UiDeps } from "../src/ui/deps.js";
import { HealthMonitor } from "../src/ui/health.js";
import { readApi } from "../src/ui/read-routes.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

/** The paths the list held before this phase, as the capabilities declare them (a `:param` segment named). */
const MOVED = [
  "GET /api/v1/calendar", "POST /api/v1/calendar/connect", "POST /api/v1/calendar/disconnect", "GET /api/v1/calendar/events",
  "POST /api/v1/calendar/local-events", "POST /api/v1/calendar/local-events/delete", "POST /api/v1/calendar/local-events/edit", "POST /api/v1/calendar/sync",
  "POST /api/v1/projects", "POST /api/v1/projects/delete", "POST /api/v1/projects/folder", "POST /api/v1/projects/files/read", "POST /api/v1/projects/files/tree", "POST /api/v1/projects/files/write",
  "GET /api/v1/rules", "GET /api/v1/rules/entry", "POST /api/v1/rules/edit", "POST /api/v1/rules/pushbacks/dismiss", "POST /api/v1/rules/skill-verdict", "POST /api/v1/rules/verdict",
  "GET /api/v1/proposals", "POST /api/v1/proposals/verdict", "POST /api/v1/improve/run",
  "GET /api/v1/pauses", "POST /api/v1/pauses/resume", "POST /api/v1/agents/stop", "POST /api/v1/alarms/dismiss", "GET /api/v1/standing", "POST /api/v1/standing",
  "GET /api/v1/overview", "GET /api/v1/runs", "GET /api/v1/queue", "GET /api/v1/workers", "GET /api/v1/spend", "GET /api/v1/failures", "GET /api/v1/health",
  "GET /api/v1/unreviewed-merges", "GET /api/v1/session", "GET /api/v1/notices",
  "GET /api/v1/items/:id", "GET /api/v1/items/graph", "GET /api/v1/items/:id/changes", "GET /api/v1/items/:id/runs/:run/transcript", "GET /api/v1/screenshot",
  "POST /api/v1/items/:id/merge-check/recheck", "POST /api/v1/attachments",
  "GET /api/v1/data/tables", "GET /api/v1/data/tables/:name", "GET /api/v1/data/autonomy", "POST /api/v1/data/ask",
  "GET /api/v1/evals", "POST /api/v1/evals/write", "GET /api/v1/plugins", "GET /api/v1/plugins/import", "POST /api/v1/plugins/import",
  "GET /api/v1/model-credential", "POST /api/v1/model-credential", "POST /api/v1/migrate", "GET /api/v1/supervisor", "POST /api/v1/supervisor",
  "POST /api/v1/packs/approvals", "GET /api/v1/routines",
];

describe("the remaining paths", () => {
  it("are all declared, each with a description, an input and an output schema", () => {
    for (const route of MOVED) {
      const c = REGISTRY.capabilities.find((x) => `${x.method} ${x.path}` === route);
      expect(c, route).toBeDefined();
      expect(c!.description.trim(), route).not.toBe("");
      expect(typeof c!.input.json, route).toBe("function");
      expect(typeof c!.output.json, route).toBe("function");
    }
  });

  it("leave the unregistered list empty with a ceiling of 0", () => {
    expect(UNREGISTERED).toEqual([]);
    expect(CEILING).toBe(0);
  });

  it("have permission read on every GET capability and owner on every POST capability", () => {
    for (const route of MOVED) {
      const c = REGISTRY.capabilities.find((x) => `${x.method} ${x.path}` === route)!;
      expect(c.permission, route).toBe(c.method === "GET" ? "read" : "owner");
    }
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
