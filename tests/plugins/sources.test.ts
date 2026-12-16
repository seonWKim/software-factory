// Plugin registry: plugins.source takes a list.
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { build } from "../../src/compose.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { GitHubIssueSource } from "../../src/impl/github/github-issue-source.js";
import type { SecretName } from "../../src/shared/secret-store.js";
import { REGISTRY, type Registry, declaredSecrets, selectPlugins, selectedSources, withPlugin } from "../../src/plugins.js";
import { FakeSlackPollSource } from ".././helpers/fakes/source.js";
import { fakeSlackPollRegistry } from ".././helpers/harness.js";
import { fakeRepoLookup } from ".././helpers/fakes/config.js";
import { REAL, root as rootWith } from "./support.js";

/** `root` with the passport key startup needs in the secret file. */
const root = (config: Record<string, unknown>): string => rootWith(config, "GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n");

describe("plugin registry: plugins.source takes a list (design 2026-11-01)", () => {
  const registry = fakeSlackPollRegistry();
  const select = (source: unknown, reg: Registry = registry) =>
    selectPlugins(reg, { store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), source } }, { platform: "linux" });
  const failure = (source: unknown): string | null => {
    try {
      select(source);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };

  it("a single string selects exactly as today, and is a list of one", () => {
    const s = select("github-issues");
    expect(s.source).toBe("github-issues");
    expect(s.sources).toBeUndefined();
    expect(selectedSources(s)).toEqual(["github-issues"]);
  });

  it("a list of one gives the same selection as the string", () => {
    expect(select(["github-issues"])).toEqual(select("github-issues"));
    expect(select(["fake-slack-poll"])).toEqual(select("fake-slack-poll"));
  });

  it("a list of two keeps both names, in order", () => {
    const s = select(["github-issues", "fake-slack-poll"]);
    expect(selectedSources(s)).toEqual(["github-issues", "fake-slack-poll"]);
    expect(s.source).toBe("github-issues");
  });

  it("an empty list selects no source (issue #282); an empty runner or llm list still fails, naming its key", () => {
    expect(failure([])).toBeNull();
    expect(selectedSources(select([]))).toEqual([]);
    const other = (key: "runner" | "llm") => () =>
      selectPlugins(registry, { store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), [key]: [] } }, { platform: "linux" });
    expect(other("runner")).toThrow(/plugins\.runner is an empty list/);
    expect(other("llm")).toThrow(/plugins\.llm is an empty list/);
  });

  it("an unknown name in the list fails, naming plugins.source and the name", () => {
    const err = failure(["github-issues", "no-such-source"]);
    expect(err).toMatch(/plugins\.source/);
    expect(err).toContain("no-such-source");
    expect(err).toContain("github-issues");
  });

  it("a non-string entry fails, naming plugins.source", () => {
    expect(failure(["github-issues", 3])).toMatch(/plugins\.source/);
  });

  it("the same name twice fails, naming plugins.source and the name", () => {
    const err = failure(["github-issues", "github-issues"]);
    expect(err).toMatch(/plugins\.source/);
    expect(err).toContain("github-issues");
  });

  it("loadConfig reports the same failures at startup", async () => {
    const cfg = (source: unknown) => root({ ...REAL, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), source } });
    // No source at all starts (issue #282); an empty runner or llm chain does not.
    expect(selectedSources((await loadConfig(cfg([]), { registry })).plugins)).toEqual([]);
    const chain = (key: "runner" | "llm") => root({ ...REAL, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), [key]: [] } });
    await expect(loadConfig(chain("runner"), { registry })).rejects.toThrow(/plugins\.runner/);
    await expect(loadConfig(chain("llm"), { registry })).rejects.toThrow(/plugins\.llm/);
    await expect(loadConfig(cfg(["github-issues", "github-issues"]), { registry })).rejects.toThrow(/plugins\.source/);
    await expect(loadConfig(cfg(["github-issues", "nope"]), { registry })).rejects.toThrow(/plugins\.source/);
  });

  it("every listed source's secrets are declared", () => {
    const reg = withPlugin(registry, "source", "secret-source", () => new FakeSlackPollSource(), [
      { name: "SLACK_APP_TOKEN" as SecretName, purpose: "the test source's token" },
    ]);
    const names = (source: unknown) => declaredSecrets(reg, select(source, reg)).map((d) => d.name);
    expect(names(["github-issues", "secret-source"])).toContain("SLACK_APP_TOKEN");
    expect(names("github-issues")).not.toContain("SLACK_APP_TOKEN");
  });

  it("build() makes one adapter per listed source and hands them all to the controller", async () => {
    const made: FakeSlackPollSource[] = [];
    const reg = fakeSlackPollRegistry(REGISTRY, () => {
      const s = new FakeSlackPollSource();
      made.push(s);
      return s;
    });
    const dir = root({
      ...REAL,
      store: { type: "sqlite" },
      plugins: { ...(REAL.plugins as object), awake: "none", source: ["github-issues", "fake-slack-poll"] },
    });
    const built = await build(await loadConfig(dir, { registry: reg }), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      const sources = built.controller.kernel.sources;
      expect(sources).toHaveLength(2);
      expect(sources[0]).toBeInstanceOf(GitHubIssueSource);
      expect(made).toHaveLength(1);
      expect(sources[1]).toBe(made[0]);
    } finally {
      await built.close();
    }
  });

  it("build() refuses two listed sources of the same type, naming plugins.source", async () => {
    let reg = fakeSlackPollRegistry();
    reg = withPlugin(reg, "source", "fake-slack-poll-2", () => new FakeSlackPollSource());
    const dir = root({
      ...REAL,
      store: { type: "sqlite" },
      plugins: { ...(REAL.plugins as object), awake: "none", source: ["github-issues", "fake-slack-poll", "fake-slack-poll-2"] },
    });
    await expect(build(await loadConfig(dir, { registry: reg }), { clock: new FakeClock(), repoLookup: fakeRepoLookup })).rejects.toThrow(/plugins\.source.*slack_thread/);
  });
});
