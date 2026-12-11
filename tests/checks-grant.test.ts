import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as autoGrant from "../src/controller/units/run-results/auto-grant.js";

// The retry-based checks grant is gone; the in-run grant replaces it (design 04-pre-push-gates).
describe("retry-based checks grant removed", () => {
  it("auto-grant no longer exports checksGrant", () => {
    expect("checksGrant" in autoGrant).toBe(false);
  });
  it("sources hold no grant_tests field or quoted-text check", () => {
    for (const f of ["src/controller/units/run-results/retry.ts", "src/controller/units/run-results/auto-grant.ts"]) {
      const text = readFileSync(f, "utf8");
      expect(text).not.toMatch(/grant_tests|checksGrant/);
    }
  });
  it("the needs_human grant stays", () => {
    expect(typeof autoGrant.autoGrants).toBe("function");
  });
});
