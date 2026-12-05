// Declarations of the overview, runs, queue, workers, spend, health, items, data, evals, plugins, supervisor and remaining capabilities (design 09-api-registry).

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";

const ROUTES = [
  "GET /api/v1/overview", "GET /api/v1/runs", "GET /api/v1/queue", "GET /api/v1/workers", "GET /api/v1/spend", "GET /api/v1/failures", "GET /api/v1/health",
  "GET /api/v1/unreviewed-merges", "GET /api/v1/session", "GET /api/v1/notices",
  "GET /api/v1/items/:id", "GET /api/v1/items/graph", "GET /api/v1/items/:id/changes", "GET /api/v1/items/:id/runs/:run/transcript", "GET /api/v1/screenshot",
  "POST /api/v1/items/:id/merge-check/recheck", "POST /api/v1/attachments",
  "GET /api/v1/data/tables", "GET /api/v1/data/tables/:name", "GET /api/v1/data/autonomy", "POST /api/v1/data/ask",
  "GET /api/v1/evals", "POST /api/v1/evals/write", "GET /api/v1/plugins", "GET /api/v1/plugins/import", "POST /api/v1/plugins/import",
  "GET /api/v1/model-credential", "POST /api/v1/model-credential", "POST /api/v1/migrate", "GET /api/v1/supervisor", "POST /api/v1/supervisor",
  "POST /api/v1/packs/approvals", "GET /api/v1/routines",
];

const capability = (route: string) => REGISTRY.capabilities.find((x) => `${x.method} ${x.path}` === route);

describe("the reads and remaining paths", () => {
  it("are all declared, each with a description, an input and an output schema", () => {
    for (const route of ROUTES) {
      const c = capability(route);
      expect(c, route).toBeDefined();
      expect(c!.description.trim(), route).not.toBe("");
      expect(typeof c!.input.json, route).toBe("function");
      expect(typeof c!.output.json, route).toBe("function");
    }
  });

  it("have permission read on every GET capability and owner on every POST capability", () => {
    for (const route of ROUTES) {
      const c = capability(route)!;
      expect(c.permission, route).toBe(c.method === "GET" ? "read" : "owner");
    }
  });
});
