import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { TOP_LEVEL_KEYS } from "../../src/config-keys.js"; import { ConfigKeyError } from "../../src/shared/config-errors.js";
import { REAL, SQLITE, loadError, root } from "../helpers/config-keys-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("coordination config (design §5, 2026-11-03)", () => {
  it("max_coordination_cost is read from factory.config.json: the checked-in value is 2.5, the default", async () => {
    const { coordinationConfig } = await import("../../src/core/config.js");
    expect(REAL.max_coordination_cost).toBe(2.5);
    expect(coordinationConfig(REAL)).toMatchObject({ max_cost: 2.5, hotspot_weight: 3 });
    expect(coordinationConfig({ ...REAL, max_coordination_cost: 4 }).max_cost).toBe(4);
    expect(coordinationConfig({}).max_cost).toBe(2.5);
  });

  it.each([0, -1, "2.5", null, true])("max_coordination_cost %j fails at startup, like other numeric keys", async (value) => {
    const err = await loadError({ ...SQLITE, max_coordination_cost: value });
    expect(err).toBeInstanceOf(ConfigKeyError);
    expect(err.message).toContain("max_coordination_cost must be a number above 0");
  });

  it("hotspot_weight and hotspot_paths are checked at startup too", async () => {
    expect((await loadError({ ...SQLITE, hotspot_weight: 0 })).message).toContain("hotspot_weight must be a number above 0");
    expect((await loadError({ ...SQLITE, hotspot_paths: ["ok", ""] })).message).toContain("hotspot_paths must be a list of non-empty paths");
  });

  it("mechanical_paths and mechanical_weight load with their defaults, and compose passes them into the coordination config", async () => {
    const { coordinationConfig } = await import("../../src/core/config.js");
    const { DEFAULT_MECHANICAL } = await import("../../src/core/coordination.js");
    const defaults = ["docs/design/", "docs/design.md", "docs/plugins.md", "docs/plugins/"];
    expect(DEFAULT_MECHANICAL).toEqual(defaults);
    expect(coordinationConfig({})).toMatchObject({ mechanical: defaults, mechanical_weight: 0.25 });
    expect(REAL).toMatchObject({ mechanical_paths: defaults, mechanical_weight: 0.25 });
    expect(TOP_LEVEL_KEYS).toEqual(expect.arrayContaining(["mechanical_paths", "mechanical_weight"]));
    const loaded = await loadConfig(root(SQLITE));
    expect(loaded.config.coordination).toMatchObject({ max_cost: 2.5, hotspot_weight: 3, mechanical: defaults, mechanical_weight: 0.25 });
    const custom = await loadConfig(root({ ...SQLITE, mechanical_paths: ["gen/"], mechanical_weight: 0.5, max_coordination_cost: 4 }));
    expect(custom.config.coordination).toMatchObject({ max_cost: 4, mechanical: ["gen/"], mechanical_weight: 0.5 });
  });

  it.each([0, 1, 1.5, -0.25, "0.25", null])("mechanical_weight %j fails at startup: it must be above 0 and below 1.0", async (value) => {
    const err = await loadError({ ...SQLITE, mechanical_weight: value });
    expect(err).toBeInstanceOf(ConfigKeyError);
    expect(err.message).toContain("mechanical_weight must be a number above 0 and below 1.0");
  });

  it("mechanical_paths must be a list of non-empty paths", async () => {
    expect((await loadError({ ...SQLITE, mechanical_paths: ["ok", ""] })).message).toContain("mechanical_paths must be a list of non-empty paths");
    expect((await loadError({ ...SQLITE, mechanical_paths: "docs/" })).message).toContain("mechanical_paths must be a list of non-empty paths");
  });

  it("conflict_window_days defaults to 3 and is read from factory.config.json", async () => {
    const { coordinationConfig } = await import("../../src/core/config.js");
    expect(TOP_LEVEL_KEYS).toContain("conflict_window_days");
    expect(coordinationConfig({}).conflict_window_days).toBe(3);
    expect((await loadConfig(root(SQLITE))).config.coordination).toMatchObject({ conflict_window_days: 3 });
    const custom = await loadConfig(root({ ...SQLITE, conflict_window_days: 7 }));
    expect(custom.config.coordination).toMatchObject({ conflict_window_days: 7 });
  });

  it.each([0, -1, 1.5, "3", null])("conflict_window_days %j fails at startup: it must be a positive integer", async (value) => {
    const err = await loadError({ ...SQLITE, conflict_window_days: value });
    expect(err).toBeInstanceOf(ConfigKeyError);
    expect(err.message).toContain("conflict_window_days must be a positive integer");
  });
});

describe("config keys: path_companions (design 04-triage.md)", () => {
  it("a config that sets it loads without an unknown-key error", async () => {
    const loaded = await loadConfig(root({ ...SQLITE, path_companions: [{ when: "src/a.ts", also: ["docs/a/"] }] }));
    expect(loaded.config.path_companions).toEqual([{ when: "src/a.ts", also: ["docs/a/"] }]);
  });

  it("an absent key loads with no companions", async () => {
    const rest: Record<string, unknown> = { ...SQLITE };
    delete rest.path_companions;
    expect((await loadConfig(root(rest))).config.path_companions).toEqual([]);
  });

  it("a bad entry and an unknown key inside an entry fail with the key and the entry index, in one error", async () => {
    const err = await loadError({ ...SQLITE, path_companions: [{ when: "src/a.ts", also: ["b"] }, { when: "", also: ["b"], extra: 1 }] });
    expect(err).toBeInstanceOf(ConfigKeyError);
    expect(err.message).toContain("path_companions[1].when");
    expect(err.message).toContain('path_companions[1] has unknown key "extra"');
    expect(err.message).not.toContain("path_companions[0]");
  });
});
