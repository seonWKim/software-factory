import { describe, expect, it } from "vitest";
import { checkConfigKeys } from "../src/config-keys.js";
import { ConfigKeyError } from "../src/shared/config-errors.js";
import { coordinationConfig } from "../src/core/config.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { runSettings } from "../src/settings-cmd.js";
import { newStore } from "./helpers/store.js";

describe("hold_policy and hotspot_mode at config load (issue #314)", () => {
  const problems = (raw: Record<string, unknown>): readonly string[] => {
    try {
      checkConfigKeys(raw);
      return [];
    } catch (err) {
      return err instanceof ConfigKeyError ? err.problems : [String(err)];
    }
  };
  const BAD_POLICIES: unknown[] = [
    { mode: "later" },
    "run",
    { mode: "run_after_minutes", minutes: 0 },
    { mode: "run_after_minutes", minutes: 1.5 },
    { mode: "run_after_minutes", minutes: "20" },
    { mode: "hold", minutes: 5 },
  ];

  it("an unknown mode or minutes that is not a positive integer fails", () => {
    for (const hold_policy of BAD_POLICIES) {
      expect(problems({ hold_policy }), JSON.stringify(hold_policy)).toEqual([expect.stringMatching(/^hold_policy/)]);
      expect(() => coordinationConfig({ hold_policy })).toThrow(/hold_policy/);
    }
  });

  it("an unknown hotspot_mode fails", () => {
    expect(problems({ hotspot_mode: "soft" })).toEqual([expect.stringMatching(/^hotspot_mode must be "policy" or "hold"/)]);
  });

  it("valid values load; run_after_minutes without minutes means 120; absent keys take the defaults (run_after_minutes 120)", () => {
    expect(problems({ hold_policy: { mode: "run" }, hotspot_mode: "hold" })).toEqual([]);
    expect(coordinationConfig({ hold_policy: { mode: "run_after_minutes" } }).hold_policy).toEqual({ mode: "run_after_minutes", minutes: 120 });
    expect(coordinationConfig({})).toMatchObject({ hold_policy: { mode: "run_after_minutes", minutes: 120 }, hotspot_mode: "policy" });
    // mode hold is still a valid value: it keeps a run held until /approve.
    expect(coordinationConfig({ hold_policy: { mode: "hold" } }).hold_policy).toEqual({ mode: "hold" });
  });

  it("factory settings set refuses the same values and accepts a valid one", async () => {
    const { store } = await newStore(new FakeClock());
    const deps = { store, base: { file: {}, layers: { defaults: {}, projects: {} } }, repo: { owner: "o", name: "r" }, resolveProject: async () => ({ key: "k", label: "l" }), actor: "local:owner" };
    for (const v of BAD_POLICIES) {
      const r = await runSettings(deps, { action: "set", key: "hold_policy", value: JSON.stringify(v) });
      expect(r, JSON.stringify(v)).toMatchObject({ ok: false, lines: [expect.stringMatching(/^refused: hold_policy/)] });
    }
    expect(await store.listSettingOverrides()).toEqual([]);
    expect(await runSettings(deps, { action: "set", key: "hold_policy", value: '{"mode":"run_after_minutes","minutes":30}' })).toMatchObject({ ok: true });
    expect((await store.listSettingOverrides()).map((o) => o.key)).toContain("hold_policy");
  });
});
