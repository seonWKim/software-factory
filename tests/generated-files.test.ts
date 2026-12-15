import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkConfigKeys } from "../src/config-keys.js";
import { coordinationConfig } from "../src/core/config.js";
import { DEFAULT_COORDINATION, coordinationCost, pathWeight } from "../src/core/coordination.js";

const GEN = ["docs/api/openapi.json", "web/src/api/generated.ts"];
const S = { ...DEFAULT_COORDINATION, generated: GEN };

describe("generated files weigh nothing", () => {
  it("a generated path weighs 0, keeps its conflict count, and a folder entry covers files under it", () => {
    const conflicts = new Map([["docs/api/openapi.json", 5], ["gen/a.ts", 4]]);
    expect(pathWeight("docs/api/openapi.json", conflicts, S)).toMatchObject({ weight: 0, conflicts: 5 });
    expect(pathWeight("gen/a.ts", conflicts, { ...S, generated: ["gen/"] }).weight).toBe(0);
    expect(pathWeight("docs/api/openapi.json", conflicts, DEFAULT_COORDINATION).weight).toBeGreaterThan(0);
  });

  it("two items sharing only generated files have no shared paths and cost 0", () => {
    const conflicts = new Map([["web/src/api/generated.ts", 9]]);
    const r = coordinationCost([...GEN, "src/a.ts"], [...GEN, "src/b.ts"], conflicts, S);
    expect(r).toEqual({ shared: [], cost: 0 });
    expect(coordinationCost(GEN, GEN, conflicts, DEFAULT_COORDINATION).cost).toBeGreaterThanOrEqual(2.5);
  });

  it("a malformed entry fails with a message naming generated; absent is off", () => {
    for (const generated of ["x", [""], [1], {}]) {
      expect(() => coordinationConfig({ generated })).toThrow(/generated/);
      expect(() => checkConfigKeys({ generated })).toThrow(/generated/);
    }
    expect(coordinationConfig({}).generated).toBeUndefined();
    expect(coordinationConfig({ generated: GEN }).generated).toEqual(GEN);
  });

  it("factory.config.json lists the two API files", () => {
    const cfg = JSON.parse(readFileSync(new URL("../factory.config.json", import.meta.url), "utf8"));
    expect(cfg.generated).toEqual(expect.arrayContaining(GEN));
  });
});
