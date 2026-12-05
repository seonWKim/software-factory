// No hand-wired route answers the tasks paths (design 09-api-registry).

import { describe, expect, it } from "vitest";
import { PROJECTS_PATH, PROJECT_DELETE_PATH } from "../src/ui/projects-api.js";
import { TASK_WRITES } from "../src/ui/tasks-api.js";
import { PATHS, code } from "./api-tasks-paths.js";

describe("the hand-wired routes", () => {
  it("TASK_WRITES keeps no tasks key, only the projects keys, and read-routes.ts no longer wires the preview", () => {
    const keys = Object.keys(TASK_WRITES);
    for (const p of PATHS) expect(keys, p).not.toContain(p);
    expect(keys.filter((k) => k.startsWith("/api/v1/tasks"))).toEqual([]);
    expect(keys).toEqual(expect.arrayContaining([PROJECTS_PATH, PROJECT_DELETE_PATH]));
    const routes = code("src/ui/read-routes.ts");
    expect(routes).not.toMatch(/\breadTaskPreview\b|\bTASK_PREVIEW_PATH\b|tasks\/preview/);
    expect(code("src/ui/tasks-api.ts")).not.toMatch(/\bTASK_PREVIEW_PATH\b/);
  });
});
