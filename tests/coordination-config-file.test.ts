import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/load-config.js";
import { DEFAULT_COORDINATION } from "../src/core/coordination.js";
import { config } from "./helpers/fakes/config.js";
import { planInputOf } from "./helpers/plan-input.js";
import { tempDir } from "./helpers/temp-dir.js";

describe("factory.config.json coordination keys reach the run scheduler's plan (issue #314)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("max_coordination_cost, hotspot_weight, hotspot_paths, hold_policy and hotspot_mode go from the file to planRunRequests", async () => {
    const real = JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")) as Record<string, unknown>;
    const dir = tempDir("sf-coordination-");
    mkdirSync(join(dir, "prompts"));
    for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
    const keys = {
      max_coordination_cost: 7, hotspot_weight: 4, hotspot_paths: ["lib/hot.ts"],
      hold_policy: { mode: "run_after_minutes", minutes: 5 }, hotspot_mode: "hold",
    };
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...real, ...keys }));
    writeFileSync(join(dir, ".secrets"), "MYSQL_PASSWORD=pw\nGITHUB_TOKEN=gh\n");
    vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, ".secrets"));
    const { config: loaded } = await loadConfig(dir);
    const expected = {
      ...DEFAULT_COORDINATION, max_cost: 7, hotspot_weight: 4, hotspots: ["lib/hot.ts"],
      hold_policy: { mode: "run_after_minutes", minutes: 5 }, hotspot_mode: "hold",
      generated: real.generated, generated_command: real.generated_command,
    };
    expect(loaded.coordination).toEqual(expected);
    expect((await planInputOf({ ...config, coordination: loaded.coordination! })).coordination).toEqual(expected);
  });
});
