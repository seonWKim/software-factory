// The ratchet of unregistered /api/v1 paths (design 09-api-registry): every path in src/ui/ or web/src/api/routes.ts that
// no capability declares is on the list in src/api/unregistered.ts, which may only shrink.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { CEILING, UNREGISTERED } from "../src/api/unregistered.js";
import { buildRegistry, declare, registryWrites } from "../src/api/registry.js";
import { object } from "../src/api/schema.js";
import { MOVED_READS, MOVED_WRITES, SCANNED, apiPaths, ratchet, read, unregistered } from "./helpers/api-architecture.js";

describe("the ratchet of unregistered /api/v1 paths", () => {
  const found = unregistered(REGISTRY, SCANNED.map(read));

  it("holds every /api/v1 path in src/ui/ and web/src/api/routes.ts that no capability declares", () => {
    expect(ratchet(found, UNREGISTERED, CEILING).unlisted).toEqual([]);
  });

  it("does not grow past its ceiling, and holds none of the paths moved into the registry", () => {
    expect(UNREGISTERED.length).toBeLessThanOrEqual(CEILING);
    for (const path of [...MOVED_READS, ...MOVED_WRITES]) {
      expect(UNREGISTERED).not.toContain(path);
      expect(found).not.toContain(path);
    }
  });

  it("holds the item commands path no more: items.command declares it, and CEILING is the list's length", () => {
    expect(REGISTRY.capabilities.find((c) => c.id === "items.command")).toMatchObject({ method: "POST", permission: "owner", path: "/api/v1/items/:id/commands", max_body: 16 * 1024 });
    expect(registryWrites(REGISTRY, "/api/v1/items/wi_1/commands")).toBe(true);
    expect(UNREGISTERED).not.toContain("/api/v1/items/:param/commands");
    expect(found).not.toContain("/api/v1/items/:param/commands");
    expect(CEILING).toBe(UNREGISTERED.length);
  });

  it("fails on a new hand-written path, and on a list grown past the ceiling; a declared path passes", () => {
    const route = 'const NEW_PATH = "/api/v1/fixture/new"; // a hand route; "/api/v1/in/comment" is not one';
    const page = "export const API = { thing: (id: string) => `/api/v1/things/${encodeURIComponent(id)}/parts?x=1` };";
    expect(apiPaths(route)).toEqual(["/api/v1/fixture/new"]);
    expect(apiPaths(page)).toEqual(["/api/v1/things/:param/parts"]);
    const hand = unregistered(REGISTRY, [...SCANNED.map(read), route, page]);
    expect(ratchet(hand, UNREGISTERED, CEILING).unlisted).toEqual(["/api/v1/fixture/new", "/api/v1/things/:param/parts"]);
    expect(ratchet(found, [...UNREGISTERED, "/api/v1/fixture/new"], CEILING).over).toBe(1);
    const fixture = buildRegistry([declare({ id: "fixture.new", area: "fixture", description: "New.", permission: "read", method: "GET", path: "/api/v1/fixture/new", input: object({}), output: object({}), run: () => ({}) })]);
    expect(unregistered(fixture, [route])).toEqual([]);
    expect(unregistered(fixture, ["const verb = (v: string) => `/api/v1/fixture/${v}`;"])).toEqual([]);
  });
});
