import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stallConfig } from "../src/config-values.js";
import { STALL_DEFAULTS } from "../src/core/config.js";
import { SETTABLE_DEFAULTS } from "../src/core/settings.js";
import { SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import stallMinutes from "../src/worker/settings/stall-minutes.setting.js";

describe("stall_minutes setting", () => {
  it("is an integer worker setting, default 20, changed at runtime", () => {
    expect(stallMinutes).toMatchObject({ key: "stall_minutes", owner: "worker", type: "integer", default: 20, changed_by: "runtime" });
    expect(SETTABLE_KEYS).toContain("stall_minutes");
  });

  it("matches STALL_DEFAULTS and the settable defaults", () => {
    expect(STALL_DEFAULTS.stall_minutes).toBe(20);
    expect(stallMinutes.default).toBe(STALL_DEFAULTS.stall_minutes);
    expect(SETTABLE_DEFAULTS.stall_minutes).toBe(20);
  });

  it("is read from the file config when set, else defaults to 20", () => {
    expect(stallConfig({ stall_minutes: 45 }).stall_minutes).toBe(45);
    expect(stallConfig({}).stall_minutes).toBe(20);
    expect(() => stallConfig({ stall_minutes: 0 })).toThrow(/stall_minutes/);
  });

  it("is listed in the generated worker settings doc with default 20", () => {
    const doc = readFileSync("docs/settings/worker.md", "utf8");
    expect(doc).toMatch(/^\| `stall_minutes` \| worker \| runtime \|.*\| `20` \|/m);
    expect(readFileSync("docs/settings.md", "utf8")).toContain("settings/worker.md");
  });
});
