// Every API declaration is complete (design 09-api-registry): description, input and output schemas, kind, permission.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { type Declared, declare } from "../src/api/registry.js";
import { object, string } from "../src/api/schema.js";
import { lacks } from "./helpers/api-architecture.js";

describe("every declaration", () => {
  it("has a description, an input and an output schema, a kind (GET or POST) and a permission (read or owner)", () => {
    expect(REGISTRY.capabilities.length).toBeGreaterThan(0);
    for (const c of REGISTRY.capabilities) expect({ id: c.id, lacks: lacks(c) }).toEqual({ id: c.id, lacks: [] });
  });

  it("missing one is caught", () => {
    const full = declare({ id: "fixture.full", area: "fixture", description: "Full.", permission: "read", method: "GET", path: "/api/v1/fixture/full", input: object({}), output: object({ a: string() }), run: () => ({ a: "" }) });
    expect(lacks(full)).toEqual([]);
    const without = (field: keyof Declared) => ({ ...full, [field]: undefined }) as unknown as Declared;
    expect(lacks(without("description"))).toEqual(["description"]);
    expect(lacks({ ...full, description: " " })).toEqual(["description"]);
    expect(lacks(without("input"))).toEqual(["input"]);
    expect(lacks(without("output"))).toEqual(["output"]);
    expect(lacks(without("method"))).toEqual(["kind"]);
    expect(lacks(without("permission"))).toEqual(["permission"]);
    expect(lacks({ ...full, permission: "anyone" } as unknown as Declared)).toEqual(["permission"]);
  });
});
