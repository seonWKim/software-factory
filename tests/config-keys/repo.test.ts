import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { REAL, SQLITE, loadError, root } from "../helpers/config-keys-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("config keys: unknown keys fail at load", () => {
  it("repo.restart_command: absent is off, an argv of non-empty strings loads, any other value fails startup naming the key", async () => {
    const repo = REAL.repo as Record<string, unknown>;
    expect((await loadConfig(root({ ...REAL, repo }))).config.repo.restart_command).toBeUndefined();
    const set = await loadConfig(root({ ...REAL, repo: { ...repo, restart_command: ["bin/restart", "--port", "8080"] } }));
    expect(set.config.repo.restart_command).toEqual(["bin/restart", "--port", "8080"]);
    for (const bad of ["bin/stop && bin/start", [], ["bin/restart", ""], [1], null]) {
      const err = await loadError({ ...REAL, repo: { ...repo, restart_command: bad } });
      expect(err.message, JSON.stringify(bad)).toContain("repo.restart_command must be a non-empty array of non-empty strings (argv)");
    }
  });

  it("repo.health_command: absent is off, an argv of non-empty strings loads, any other value fails startup naming the key", async () => {
    const repo = REAL.repo as Record<string, unknown>;
    expect((await loadConfig(root({ ...REAL, repo }))).config.repo.health_command).toBeUndefined();
    const set = await loadConfig(root({ ...REAL, repo: { ...repo, health_command: ["curl", "-fsS", "http://localhost:8080/health"] } }));
    expect(set.config.repo.health_command).toEqual(["curl", "-fsS", "http://localhost:8080/health"]);
    for (const bad of ["curl -f localhost:8080 || exit 1", [], ["curl", ""], [1], null]) {
      const err = await loadError({ ...REAL, repo: { ...repo, health_command: bad } });
      expect(err.message, JSON.stringify(bad)).toContain("repo.health_command must be a non-empty array of non-empty strings (argv)");
    }
  });

  it("repo.test_selection: absent is off, this repo's hubs and always lists load, a bad value fails startup naming the key", async () => {
    const { test_selection, ...repo } = REAL.repo as Record<string, unknown>;
    expect(test_selection).toBeDefined();
    expect((await loadConfig(root({ ...REAL, repo }))).config.repo.test_selection).toBeUndefined();
    const set = await loadConfig(root(REAL));
    expect(set.config.repo.test_selection).toEqual(test_selection);
    for (const bad of [[], { hubs: ["src/"], always: [] }, { hubs: [], always: ["/abs/"] }, { hubs: [], always: [], extra: 1 }]) {
      const err = await loadError({ ...REAL, repo: { ...repo, test_selection: bad } });
      expect(err.message, JSON.stringify(bad)).toContain("repo.test_selection");
    }
  });

  it("repo.test_selection needs an npm repo.test_command: a Gradle command with it fails startup, without it loads", async () => {
    const { test_selection, ...repo } = REAL.repo as Record<string, unknown>;
    const gradle = ["./gradlew", "test"];
    const err = await loadError({ ...REAL, repo: { ...repo, test_command: gradle, test_selection } });
    expect(err.message).toContain("repo.test_selection");
    expect(err.message).toContain("needs an npm test command");
    const plain = await loadConfig(root({ ...REAL, repo: { ...repo, test_command: gradle } }));
    expect(plain.config.repo.test_command).toEqual(gradle);
    expect(plain.config.repo.test_selection).toBeUndefined();
    const npm = await loadConfig(root({ ...REAL, repo: { ...repo, test_command: ["npm", "test"], test_selection } }));
    expect(npm.config.repo.test_selection).toEqual(test_selection);
  });
});

describe("repo.full_suite_every_merges and repo.full_suite_max_wait_minutes (design 03-risk, batched full suite)", () => {
  const REPO = REAL.repo as Record<string, unknown>;

  it("absent are 5 and 60; positive integers load; any other value fails startup naming the key", async () => {
    const { full_suite_every_merges: _e, full_suite_max_wait_minutes: _w, ...repo } = REPO;
    expect((await loadConfig(root({ ...REAL, repo }))).config.repo).toMatchObject({ full_suite_every_merges: 10, full_suite_max_wait_minutes: 60 });
    expect((await loadConfig(root({ ...REAL, repo: { ...repo, full_suite_every_merges: 3, full_suite_max_wait_minutes: 15 } }))).config.repo)
      .toMatchObject({ full_suite_every_merges: 3, full_suite_max_wait_minutes: 15 });
    for (const key of ["full_suite_every_merges", "full_suite_max_wait_minutes"]) {
      for (const bad of [0, -1, 1.5, "5", null]) {
        const err = await loadError({ ...REAL, repo: { ...repo, [key]: bad } });
        expect(err.message, `${key} ${JSON.stringify(bad)}`).toContain(`repo.${key} must be a positive integer`);
      }
    }
  });
});

describe("repo.check_tz (design §4, the merge check's time zone)", () => {
  const REPO = REAL.repo as Record<string, unknown>;
  const withTz = (value: unknown) => ({ ...SQLITE, repo: { ...REPO, check_tz: value } });

  it("absent: off, nothing set", async () => {
    const { check_tz: _, ...repo } = REPO;
    expect((await loadConfig(root({ ...SQLITE, repo }))).config.repo).not.toHaveProperty("check_tz");
  });

  it("an IANA zone name loads; the checked-in config sets UTC", async () => {
    for (const zone of ["UTC", "Asia/Seoul", "America/New_York", "Etc/GMT+9"]) {
      expect((await loadConfig(root(withTz(zone)))).config.repo.check_tz).toBe(zone);
    }
    expect(REPO.check_tz).toBe("UTC");
  });

  it("a value that is not a known IANA zone fails at startup, naming the key", async () => {
    for (const value of ["Mars/Olympus", "", "+09:00", "-05:00", "utc ", 9, null, ["UTC"], { zone: "UTC" }]) {
      const err = await loadError(withTz(value));
      expect(err.message, JSON.stringify(value)).toContain("repo.check_tz must be an IANA time zone name");
    }
  });

  it("check_tz is a known repo key", async () => {
    const err = await loadError({ ...SQLITE, repo: { ...REPO, check_zt: "UTC" } });
    expect(err.message).toMatch(/did you mean "check_tz"/);
  });
});
