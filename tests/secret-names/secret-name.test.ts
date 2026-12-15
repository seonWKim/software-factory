import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { type SecretName, secretName } from "../../src/shared/secret-store.js";
import { PLUGIN_KINDS, REGISTRY, type Registry, withPlugin } from "../../src/plugins.js";
import { sorted } from "../helpers/secret-names-fixture.js";

describe("secretName()", () => {
  it("accepts upper-case names with digits and underscores", () => {
    for (const ok of ["SLACK_BOT_TOKEN", "GITHUB_TOKEN", "A", "DB2_PASSWORD", "X_"]) {
      const name: SecretName = secretName(ok);
      expect(name).toBe(ok);
    }
  });

  it("throws for lower-case letters, empty strings, spaces, hyphens and a leading digit", () => {
    for (const bad of ["slack_bot_token", "Slack_Token", "", " ", "SLACK BOT", "SLACK-BOT-TOKEN", "1_TOKEN", "9", "_TOKEN"]) {
      expect(() => secretName(bad), JSON.stringify(bad)).toThrow(/not a secret name/);
    }
  });
});

describe("registry: each plugin declares its secrets", () => {
  const names = (kind: keyof Registry, plugin: string) => sorted(REGISTRY[kind].secrets[plugin]!.map((d) => d.name));

  it("every registered plugin has a declaration list, and nothing else does", () => {
    for (const kind of PLUGIN_KINDS) {
      expect(sorted(Object.keys(REGISTRY[kind].secrets)), kind).toEqual(sorted(Object.keys(REGISTRY[kind].plugins)));
    }
  });

  it("each declaration has a one-line purpose", () => {
    for (const kind of PLUGIN_KINDS) {
      for (const [plugin, decls] of Object.entries(REGISTRY[kind].secrets)) {
        for (const d of decls) {
          expect(d.purpose.trim(), `${kind}.${plugin} ${d.name}`).not.toBe("");
          expect(d.purpose, `${kind}.${plugin} ${d.name}`).not.toContain("\n");
        }
      }
    }
  });

  it("names the secrets each plugin reads", () => {
    expect(names("broker", "github")).toEqual([]);
    expect(names("github_auth", "token")).toEqual(["GITHUB_TOKEN"]);
    expect(names("github_auth", "app")).toEqual(["GITHUB_APP_ID"]);
    expect(names("store", "sqlite")).toEqual([]);
    expect(names("runner", "claude-code")).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(names("llm", "claude-cli")).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(names("source", "github-issues")).toEqual([]);
    expect(names("secrets", "env-file")).toEqual(["SF_PASSPORT_KEY"]);
  });

  it("withPlugin without a secrets list still works and declares none", () => {
    const r = withPlugin(REGISTRY, "clock", "test-clock", () => new FakeClock());
    expect(r.clock.secrets["test-clock"]).toEqual([]);
    expect(r.clock.secrets.system).toEqual([]);
  });
});
