import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { join } from "node:path";
import { SKILL_IMPROVE_DEFAULTS, SKILL_IMPROVE_KEYS } from "../../src/core/config.js";
import { TOP_LEVEL_KEYS } from "../../src/config-keys.js"; import { ConfigKeyError } from "../../src/shared/config-errors.js";
import { REAL, SQLITE, loadError, root } from "../helpers/config-keys-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("config keys: defaults and projects", () => {
  const ID = "seonWKim/software-factory";
  const PROJECT_KEYS = ["max_attempts", "max_diff_lines", "max_diff_files", "budgets", "floors"];

  it("an unknown key inside a project names the project and the key, lists the project keys and suggests", async () => {
    const err = await loadError({ ...REAL, projects: { [ID]: { max_dif_lines: 10 } } });
    expect(err).toBeInstanceOf(ConfigKeyError);
    expect(err.message).toBe(
      `unknown config key "max_dif_lines" at projects["${ID}"].max_dif_lines; valid project "${ID}" keys: ${PROJECT_KEYS.join(", ")}; did you mean "max_diff_lines"?`,
    );
  });

  it("a far-off key inside a project gets no suggestion", async () => {
    const err = await loadError({ ...REAL, projects: { [ID]: { zebra: 1 } } });
    expect(err.message).toContain(`projects["${ID}"].zebra`);
    expect(err.message).not.toContain("did you mean");
  });

  it("an unknown key inside defaults fails against the project keys", async () => {
    const err = await loadError({ ...REAL, defaults: { workers: 2 } });
    expect(err.message).toContain(`unknown config key "workers" at defaults.workers; valid defaults keys: ${PROJECT_KEYS.join(", ")}`);
  });

  it("unknown keys at top level and inside a project are all reported in one error, before the project ID check", async () => {
    const err = (await loadError({ ...SQLITE, zebra: 1, projects: { "other/repo": { dials: {} } } })) as ConfigKeyError;
    expect(err.problems).toHaveLength(2);
    expect(err.message).toContain('"zebra"');
    expect(err.message).toContain('projects["other/repo"].dials');
  });
});

describe("skill improvement keys (design 07-self-improvement)", () => {
  it("the six keys have the decided defaults in src/core/config.ts", () => {
    expect(SKILL_IMPROVE_DEFAULTS).toEqual({
      skill_improve_drop_margin: 0.05,
      skill_improve_stall_runs: 3,
      skill_improve_target: 0.9,
      skill_improve_noise: 0.02,
      skill_drafts_per_day: 3,
      skill_draft_token_budget: 50000,
    });
    expect([...SKILL_IMPROVE_KEYS].sort()).toEqual(Object.keys(SKILL_IMPROVE_DEFAULTS).sort());
  });

  it("each is a listed top-level key, so a config setting all six loads without an unknown-key error", async () => {
    for (const k of SKILL_IMPROVE_KEYS) expect(TOP_LEVEL_KEYS, k).toContain(k);
    const config = { ...REAL, store: { type: "sqlite" }, ...SKILL_IMPROVE_DEFAULTS };
    await expect(loadConfig(root(config))).resolves.toBeDefined();
  });

  it("skill folders reuse capabilities.skill_folders: no skill_folders top-level key", async () => {
    expect(TOP_LEVEL_KEYS).not.toContain("skill_folders");
    expect(TOP_LEVEL_KEYS).toContain("capabilities");
    const err = await loadError({ ...REAL, store: { type: "sqlite" }, skill_folders: ["skills"] });
    expect(err).toBeInstanceOf(ConfigKeyError);
    expect(err.message).toContain("skill_folders");
  });
});
