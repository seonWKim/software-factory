// The tasks paths as capabilities (design 09-api-registry, 02-tasks): GET /api/v1/tasks/preview and the nine POST
// writes are declared in src/api/capabilities/tasks.ts, so the OpenAPI document and the typed client hold them; their
// entries are gone from the unregistered list, and no hand-wired route answers them.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { registryReads, registryWrites } from "../src/api/registry.js";
import { PREVIEW, WRITES, code } from "./api-tasks-paths.js";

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
