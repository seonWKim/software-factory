// Declarations of the calendar, projects, rules, proposals, pauses, agents stop, alarms dismiss, standing and improve run capabilities (design 09-api-registry).

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";

const ROUTES = [
  "GET /api/v1/calendar", "POST /api/v1/calendar/connect", "POST /api/v1/calendar/disconnect", "GET /api/v1/calendar/events",
  "POST /api/v1/calendar/local-events", "POST /api/v1/calendar/local-events/delete", "POST /api/v1/calendar/local-events/edit", "POST /api/v1/calendar/sync",
  "POST /api/v1/projects", "POST /api/v1/projects/delete", "POST /api/v1/projects/folder", "POST /api/v1/projects/files/read", "POST /api/v1/projects/files/tree", "POST /api/v1/projects/files/write",
  "GET /api/v1/rules", "GET /api/v1/rules/entry", "POST /api/v1/rules/edit", "POST /api/v1/rules/pushbacks/dismiss", "POST /api/v1/rules/skill-verdict", "POST /api/v1/rules/verdict",
  "GET /api/v1/proposals", "POST /api/v1/proposals/verdict", "POST /api/v1/improve/run",
  "GET /api/v1/pauses", "POST /api/v1/pauses/resume", "POST /api/v1/agents/stop", "POST /api/v1/alarms/dismiss", "GET /api/v1/standing", "POST /api/v1/standing",
];

const capability = (route: string) => REGISTRY.capabilities.find((x) => `${x.method} ${x.path}` === route);

describe("the workspace paths", () => {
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
