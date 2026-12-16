// src/api/index.ts keeps each capability spread of DECLARATIONS on its own line, so two items that add
// different capabilities edit different lines and do not conflict.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("src/api/index.ts layout", () => {
  it("puts each spread of the DECLARATIONS array on its own line", () => {
    const text = readFileSync(new URL("../src/api/index.ts", import.meta.url), "utf8");
    const start = text.indexOf("export const DECLARATIONS");
    const end = text.indexOf("\n];", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const lines = text.slice(start, end).split("\n").slice(1);
    const spreads = lines.map((l) => (l.match(/\.\.\.[A-Z_]+/g) ?? []).length);
    expect(spreads.filter((n) => n > 1)).toEqual([]);
    expect(spreads.some((n) => n === 1)).toBe(true);
  });
});
