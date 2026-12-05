// The tasks paths are gone from the unregistered list (design 09-api-registry).

import { describe, expect, it } from "vitest";
import { CEILING, UNREGISTERED } from "../src/api/unregistered.js";
import { PATHS } from "./api-tasks-paths.js";

describe("the unregistered list", () => {
  it("holds none of the tasks paths nor their template, and CEILING is its length", () => {
    for (const p of [...PATHS, "/api/v1/tasks/:param"]) expect(UNREGISTERED, p).not.toContain(p);
    expect(CEILING).toBe(UNREGISTERED.length);
    expect(UNREGISTERED.length).toBeLessThanOrEqual(CEILING);
  });
});
