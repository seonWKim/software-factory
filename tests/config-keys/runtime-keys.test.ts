import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { goldenConfig } from "../../src/core/config.js";
import { cleanupConfig } from "../../src/cleanup/index.js";
import { TOP_LEVEL_KEYS } from "../../src/config-keys.js"; import { ConfigKeyError } from "../../src/shared/config-errors.js";
import { REAL, SQLITE, loadError, root } from "../helpers/config-keys-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("config keys: packs (design 11-packs.md)", () => {
  it("is a top-level key, and the checked-in config, which has none, loads", async () => {
    expect(TOP_LEVEL_KEYS).toContain("packs");
    expect(REAL).not.toHaveProperty("packs");
    await expect(loadConfig(root(SQLITE))).resolves.toBeTruthy();
  });

  it("an unknown key inside packs names its path; a bad order or org names its key", async () => {
    expect((await loadError({ ...SQLITE, packs: { ordr: [] } })).message).toContain('unknown config key "ordr" at packs.ordr; valid packs keys: order, org, auto_approve_read_only; did you mean "order"?');
    expect((await loadError({ ...SQLITE, packs: { order: ["base", "org", "learned"] } })).message).toContain('packs.order leaves out the layer "project"');
    expect((await loadError({ ...SQLITE, packs: { org: "" } })).message).toContain("packs.org must be a non-empty path");
    expect((await loadError({ ...SQLITE, packs: "org" })).message).toContain("packs must be an object");
  });
});

describe("config keys: chat_eval (design 04-chat-agent)", () => {
  it("is a top-level key: the checked-in config sets chat_eval.schedule to daily and loads", async () => {
    expect(TOP_LEVEL_KEYS).toContain("chat_eval");
    expect(REAL.chat_eval).toEqual({ schedule: "daily" });
    await expect(loadConfig(root(SQLITE))).resolves.toBeTruthy();
  });

  it("an absent block loads; an unknown key or a schedule other than daily fails naming its path", async () => {
    const without: Record<string, unknown> = { ...SQLITE };
    delete without.chat_eval;
    await expect(loadConfig(root(without))).resolves.toBeTruthy();
    expect((await loadError({ ...SQLITE, chat_eval: { schedul: "daily" } })).message).toContain('unknown config key "schedul" at chat_eval.schedul; valid chat_eval keys: schedule; did you mean "schedule"?');
    expect((await loadError({ ...SQLITE, chat_eval: { schedule: "hourly" } })).message).toContain("chat_eval.schedule must be one of daily");
    expect((await loadError({ ...SQLITE, chat_eval: "daily" })).message).toContain("chat_eval must be an object");
  });
});

describe("github.history_since (design §5, Merges)", () => {
  it("is accepted in the github block, as a date or a UTC time", async () => {
    await expect(loadConfig(root({ ...SQLITE, github: { history_since: "2026-01-01" } }))).resolves.toBeTruthy();
    await expect(loadConfig(root({ ...SQLITE, github: { history_since: "2026-01-01T12:30:00Z" } }))).resolves.toBeTruthy();
  });

  it("an invalid value fails at startup, naming the setting", async () => {
    for (const history_since of ["last week", "2026-13-45", 20260101, "2026-01-01 00:00"]) {
      const err = await loadError({ ...SQLITE, github: { history_since } });
      expect(err.message).toContain("github.history_since");
    }
  });
});

describe("github.budget_share (design §5 Sources, GitHub call budget)", () => {
  it("is accepted in the github block next to min_remaining", async () => {
    await expect(loadConfig(root({ ...SQLITE, github: { min_remaining: 200, budget_share: 0.5 } }))).resolves.toBeTruthy();
    await expect(loadConfig(root({ ...SQLITE, github: { budget_share: 1 } }))).resolves.toBeTruthy();
  });

  it("a value that is not a number greater than 0 and at most 1 fails at startup, naming the key", async () => {
    for (const budget_share of [0, -0.5, 1.5, "0.5", null, true]) {
      const err = await loadError({ ...SQLITE, github: { budget_share } });
      expect(err.message).toContain("github.budget_share");
    }
  });
});

describe("auth_pause_ms (design §5 Restarts, RFC 0010 item 8)", () => {
  it("a set value loads into the core config", async () => {
    const { config } = await loadConfig(root({ ...SQLITE, auth_pause_ms: 300_000 }));
    expect(config.auth_pause_ms).toBe(300_000);
  });

  it("absent, it equals retry_max_ms (1800000 by default)", async () => {
    const { auth_pause_ms: _a, retry_max_ms: _m, ...rest } = SQLITE as Record<string, unknown>;
    const { config } = await loadConfig(root(rest));
    expect(config.auth_pause_ms).toBe(1_800_000);
    expect(config.auth_pause_ms).toBe(config.retry_max_ms);
    const custom = await loadConfig(root({ ...rest, retry_max_ms: 900_000 }));
    expect(custom.config.auth_pause_ms).toBe(900_000);
  });

  it("a value that is not a positive integer fails at load, naming the key", async () => {
    for (const auth_pause_ms of [0, -1, 1.5, "300000", null]) {
      const err = await loadError({ ...SQLITE, auth_pause_ms });
      expect(err.message).toContain("auth_pause_ms");
    }
  });
});

describe("agent_stop_checks (design §4 Pre-push gates, issue #302)", () => {
  it("is a top-level key; absent, it is 3", async () => {
    expect(TOP_LEVEL_KEYS).toContain("agent_stop_checks");
    const { agent_stop_checks: _set, ...rest } = SQLITE as Record<string, unknown>;
    expect((await loadConfig(root(rest))).config.agent_stop_checks).toBe(3);
  });

  it("a positive integer loads; the checked-in config sets it", async () => {
    expect((await loadConfig(root({ ...SQLITE, agent_stop_checks: 7 }))).config.agent_stop_checks).toBe(7);
    expect(typeof REAL.agent_stop_checks).toBe("number");
  });

  it("a value that is not a positive integer fails at startup, naming the key", async () => {
    for (const agent_stop_checks of [0, -1, 1.5, "3", null, true]) {
      const err = await loadError({ ...SQLITE, agent_stop_checks });
      expect(err.message).toContain("agent_stop_checks must be a positive integer");
    }
  });
});

describe("retention (design 08-retention)", () => {
  it("is a top-level key; absent, it gives 30, 30 and 90 days and startup goes on", async () => {
    expect(TOP_LEVEL_KEYS).toContain("retention");
    const { retention: _set, ...rest } = SQLITE as Record<string, unknown>;
    expect((await loadConfig(root(rest))).config.retention).toEqual({ outbox_days: 30, commands_days: 30, records_days: 90, raw_records_days: 7 });
  });

  it("compose passes the set values into the config; an absent key keeps its default; 0 loads", async () => {
    const { config } = await loadConfig(root({ ...SQLITE, retention: { outbox_days: 7, records_days: 0 } }));
    expect(config.retention).toEqual({ outbox_days: 7, commands_days: 30, records_days: 0, raw_records_days: 7 });
  });

  it("an unknown key under retention fails at load with a suggestion", async () => {
    const err = await loadError({ ...SQLITE, retention: { outbox_day: 7 } });
    expect(err).toBeInstanceOf(ConfigKeyError);
    expect(err.message).toContain('unknown config key "outbox_day" at retention.outbox_day');
    expect(err.message).toContain('did you mean "outbox_days"?');
  });

  it("a negative or non-integer value fails at startup, naming the key", async () => {
    for (const [key, value] of [["outbox_days", -1], ["commands_days", 1.5], ["records_days", "90"], ["records_days", null]] as const) {
      const err = await loadError({ ...SQLITE, retention: { [key]: value } });
      expect(err.message).toContain(`retention.${key} must be an integer of 0 or more`);
    }
    expect((await loadError({ ...SQLITE, retention: 30 })).message).toContain("retention must be an object");
  });
});

describe("cleanup (design 08-cleanup)", () => {
  it("is a file-only top-level key; absent, cleanup is on with keep_hours 24", async () => {
    expect(TOP_LEVEL_KEYS).toContain("cleanup");
    const { file } = await loadConfig(root(SQLITE));
    expect(cleanupConfig(file)).toEqual({ enabled: true, keep_hours: 24 });
  });

  it("reads the set values; an absent key keeps its default; keep_hours 0 loads", async () => {
    expect(cleanupConfig((await loadConfig(root({ ...SQLITE, cleanup: { enabled: false } }))).file)).toEqual({ enabled: false, keep_hours: 24 });
    expect(cleanupConfig((await loadConfig(root({ ...SQLITE, cleanup: { keep_hours: 0 } }))).file)).toEqual({ enabled: true, keep_hours: 0 });
  });

  it("keep_hours that is not an integer of 0 or more fails config load, naming the key", async () => {
    for (const keep_hours of [-1, 1.5, "24", null, true]) {
      const err = await loadError({ ...SQLITE, cleanup: { keep_hours } });
      expect(err).toBeInstanceOf(ConfigKeyError);
      expect(err.message).toContain("cleanup.keep_hours must be an integer of 0 or more");
    }
    expect((await loadError({ ...SQLITE, cleanup: { enabled: "yes" } })).message).toContain("cleanup.enabled must be true or false");
    expect((await loadError({ ...SQLITE, cleanup: 24 })).message).toContain("cleanup must be an object");
  });

  it("an unknown key under cleanup fails at load with a suggestion", async () => {
    const err = await loadError({ ...SQLITE, cleanup: { keep_hour: 24 } });
    expect(err.message).toContain('unknown config key "keep_hour" at cleanup.keep_hour');
    expect(err.message).toContain('did you mean "keep_hours"?');
  });
});

describe("golden (design 06-measurement, eval on change)", () => {
  it("is a top-level key; absent, startup succeeds and the gate is off", async () => {
    expect(TOP_LEVEL_KEYS).toContain("golden");
    const { golden: _set, ...rest } = SQLITE as Record<string, unknown>;
    const loaded = await loadConfig(root(rest));
    expect(goldenConfig(loaded.file)).toBeNull();
  });

  it("defaults replays to 1 and regression_margin to 0.05, and loads the values set, 0 and 1 included", async () => {
    await loadConfig(root({ ...SQLITE, golden: {} }));
    expect(goldenConfig({ golden: {} })).toEqual({ replays: 1, regression_margin: 0.05 });
    await loadConfig(root({ ...SQLITE, golden: { replays: 5, regression_margin: 0 } }));
    expect(goldenConfig({ golden: { replays: 5, regression_margin: 0 } })).toEqual({ replays: 5, regression_margin: 0 });
    expect(goldenConfig({ golden: { regression_margin: 1 } })).toEqual({ replays: 1, regression_margin: 1 });
  });

  it("fails startup on any other value", async () => {
    const bad = [
      { replays: 0 }, { replays: -1 }, { replays: 1.5 }, { replays: "2" }, { replays: null },
      { regression_margin: -0.01 }, { regression_margin: 1.01 }, { regression_margin: "0.1" }, { regression_margin: null },
    ];
    for (const golden of [...bad, "on", [], null, 3]) {
      const err = await loadError({ ...SQLITE, golden });
      expect(err, JSON.stringify(golden)).toBeInstanceOf(ConfigKeyError);
      expect(err.message).toContain("golden must be an object whose replays is an integer ≥ 1 (default 1) and whose regression_margin is a number from 0 to 1");
      expect(() => goldenConfig({ golden })).toThrow(/golden must be an object/);
    }
  });

  it("an unknown key under golden fails at load with a suggestion", async () => {
    const err = await loadError({ ...SQLITE, golden: { replay: 3 } });
    expect(err.message).toContain('unknown config key "replay" at golden.replay');
    expect(err.message).toContain('did you mean "replays"?');
  });
});
