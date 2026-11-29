// The tasks paths as capabilities (design 09-api-registry, 02-tasks): GET /api/v1/tasks/preview and the nine POST
// writes are declared in src/api/capabilities/tasks.ts, so the OpenAPI document and the typed client hold them; their
// entries are gone from the unregistered list, and no hand-wired route answers them.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { registryReads, registryWrites } from "../src/api/registry.js";
import { CEILING, UNREGISTERED } from "../src/api/unregistered.js";
import { PROJECTS_PATH, PROJECT_DELETE_PATH } from "../src/ui/projects-api.js";
import { TASK_WRITES } from "../src/ui/tasks-api.js";

const REPO = join(import.meta.dirname, "..");
/** Text with its comments blanked. */
const code = (p: string) => readFileSync(join(REPO, p), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/gm, "$1");

const WRITES: ReadonlyArray<readonly [string, string]> = [
  ["tasks.edit", "/api/v1/tasks/edit"], ["tasks.done", "/api/v1/tasks/done"], ["tasks.reopen", "/api/v1/tasks/reopen"],
  ["tasks.delete", "/api/v1/tasks/delete"], ["tasks.sub", "/api/v1/tasks/sub"], ["tasks.body", "/api/v1/tasks/body"],
  ["tasks.build", "/api/v1/tasks/build"], ["tasks.create-in-project", "/api/v1/tasks/create"], ["tasks.project", "/api/v1/tasks/project"],
];
const PREVIEW = "/api/v1/tasks/preview";
const PATHS = [PREVIEW, ...WRITES.map(([, p]) => p)];

describe("the tasks paths' declarations", () => {
  it("each is declared with a description, an input and an output schema, a method and a permission: the preview a read, the rest owner writes", () => {
    const preview = REGISTRY.capabilities.find((c) => c.id === "tasks.preview");
    expect(preview).toMatchObject({ area: "tasks", method: "GET", path: PREVIEW, permission: "read" });
    expect(registryReads(REGISTRY, PREVIEW)).toBe(true);
    for (const [id, path] of WRITES) {
      expect(REGISTRY.capabilities.find((c) => c.id === id), id).toMatchObject({ area: "tasks", method: "POST", path, permission: "owner" });
      expect(registryWrites(REGISTRY, path), path).toBe(true);
    }
    for (const id of ["tasks.preview", ...WRITES.map(([i]) => i)]) {
      const c = REGISTRY.capabilities.find((x) => x.id === id)!;
      expect(c.description.trim(), id).not.toBe("");
      expect(c.input.json(), id).toMatchObject({ type: "object", additionalProperties: false });
      expect(Object.keys(c.input.fields).length, id).toBeGreaterThan(0);
      expect(c.output.json(), id).toMatchObject({ type: "object" });
    }
  });

  it("are declared in src/api/capabilities/tasks.ts, after tasks.list and tasks.create", () => {
    const text = code("src/api/capabilities/tasks.ts");
    const ids = ["tasks.list", "tasks.create", "tasks.preview", ...WRITES.map(([i]) => i)];
    const at = ids.map((id) => text.indexOf(`id: "${id}"`));
    for (const [i, id] of ids.entries()) expect(at[i], id).toBeGreaterThanOrEqual(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("each input refuses an undeclared field or a wrong type with the registry's text", () => {
    const done = REGISTRY.capabilities.find((c) => c.id === "tasks.done")!;
    expect(done.input.parse({ id: "tk_x", extra: 1 })).toEqual({ ok: false, error: "extra is not a field." });
    const project = REGISTRY.capabilities.find((c) => c.id === "tasks.project")!;
    expect(project.input.parse({ id: "tk_x", project: "home", add: "yes" })).toEqual({ ok: false, error: "add must be true or false." });
  });
});

describe("the unregistered list", () => {
  it("holds none of the tasks paths nor their template, and CEILING is its length", () => {
    for (const p of [...PATHS, "/api/v1/tasks/:param"]) expect(UNREGISTERED, p).not.toContain(p);
    expect(CEILING).toBe(UNREGISTERED.length);
    expect(UNREGISTERED.length).toBeLessThanOrEqual(CEILING);
  });
});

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
