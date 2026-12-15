import { afterEach, describe, expect, it, vi } from "vitest";
import { Plugins } from "../../src/plugin-set.js";
import { loadConfig } from "../../src/load-config.js";
import { declaredSecretNames, declaredSecrets, REGISTRY, selectPlugins } from "../../src/plugins.js";
import { REAL, n, root, sorted } from "../helpers/secret-names-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the secret set is the union of the selected plugins' declarations", () => {
  it("checked-in config: the model credential, GITHUB_APP_ID, the two Slack tokens and the passport key", async () => {
    const loaded = await loadConfig(root(REAL, ""), { platform: "linux" });
    expect(sorted(declaredSecretNames(loaded.registry, loaded.plugins))).toEqual([
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "GITHUB_APP_ID",
      "SF_PASSPORT_KEY",
      "SLACK_APP_TOKEN",
      "SLACK_BOT_TOKEN",
    ]);
  });

  it("a SQLite store declares no MYSQL_PASSWORD: a value left in an old secret file is neither read nor scanned", async () => {
    const file = "MYSQL_PASSWORD=mysql-pw-value\nGITHUB_APP_ID=gh-value\n";
    const sqlite = await loadConfig(root(REAL, file), { platform: "linux" });
    expect(declaredSecretNames(sqlite.registry, sqlite.plugins).has(n("MYSQL_PASSWORD"))).toBe(false);
    const sqliteSecrets = await new Plugins(sqlite).secrets();
    expect(await sqliteSecrets.get(n("MYSQL_PASSWORD"))).toBeNull();
    expect(await sqliteSecrets.valuesForScan()).not.toContain("mysql-pw-value");
    expect(await sqliteSecrets.valuesForScan()).toContain("gh-value");
  });

  it("a name declared by several plugins appears once, with each purpose", () => {
    const sel = selectPlugins(REGISTRY, { store: { type: "sqlite" } }, { platform: "linux" });
    const cred = declaredSecrets(REGISTRY, sel).filter((d) => d.name === "CLAUDE_CODE_OAUTH_TOKEN");
    expect(cred).toHaveLength(1);
    for (const plugin of [REGISTRY.runner.secrets["claude-code"]!, REGISTRY.llm.secrets["claude-cli"]!]) {
      expect(cred[0]!.purpose).toContain(plugin.find((d) => d.name === "CLAUDE_CODE_OAUTH_TOKEN")!.purpose);
    }
  });
});
