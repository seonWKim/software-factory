import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { type Secret, type SecretName, type SecretStore } from "../../src/shared/secret-store.js";
import { type SecretDeclaration } from "../../src/plugins.js";
import { doctorChecks, ensureSecretFile, neededSecrets, secretChecks, secretsToPrompt } from "../../src/setup.js";
import { tempDir } from "../helpers/temp-dir.js";
import { REAL, n, root } from "../helpers/secret-names-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

class MapSecrets implements SecretStore {
  constructor(private readonly values: Record<string, string>) {}
  async get(name: SecretName): Promise<Secret | null> {
    const v = this.values[name];
    return v === undefined ? null : { name, reveal: () => v, toJSON: () => `[secret ${name}]` };
  }
  async valuesForScan(): Promise<readonly string[]> {
    return Object.values(this.values);
  }
}

describe("doctor and setup follow the declared secrets", () => {
  const DECLS: SecretDeclaration[] = [
    { name: n("CLAUDE_CODE_OAUTH_TOKEN"), purpose: "oauth", oneOf: "model credential" },
    { name: n("ANTHROPIC_API_KEY"), purpose: "api key", oneOf: "model credential" },
    { name: n("GITHUB_TOKEN"), purpose: "github" },
    { name: n("SLACK_BOT_TOKEN"), purpose: "posts to Slack" },
  ];

  it("secretChecks: one check per name, one per oneOf group, missing ones FAIL with the setup hint", async () => {
    const checks = await secretChecks(DECLS, new MapSecrets({ ANTHROPIC_API_KEY: "k", GITHUB_TOKEN: "g" }));
    expect(checks).toEqual([
      { ok: true, msg: "model credential present (ANTHROPIC_API_KEY)" },
      { ok: true, msg: "GITHUB_TOKEN present" },
      { ok: false, msg: "SLACK_BOT_TOKEN missing: posts to Slack (run: npm run setup)" },
    ]);
    const none = await secretChecks(DECLS, new MapSecrets({}));
    expect(none[0]).toEqual({
      ok: false,
      msg: "model credential missing: one of CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY (run: npm run setup)",
    });
    expect(JSON.stringify(checks)).not.toMatch(/"k"|"g"/);
  });

  it("setup asks for each missing or rotated secret, a oneOf group once (its first member) and only when none is set", async () => {
    const asked = async (values: Record<string, string>, rotate: SecretName[] = []) =>
      (await secretsToPrompt(DECLS, new MapSecrets(values), rotate)).map((d) => d.name);
    expect(await asked({})).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "GITHUB_TOKEN", "SLACK_BOT_TOKEN"]);
    expect(await asked({ ANTHROPIC_API_KEY: "k", GITHUB_TOKEN: "g", SLACK_BOT_TOKEN: "s" })).toEqual([]);
    expect(await asked({ ANTHROPIC_API_KEY: "k", GITHUB_TOKEN: "g", SLACK_BOT_TOKEN: "s" }, [n("SLACK_BOT_TOKEN"), n("CLAUDE_CODE_OAUTH_TOKEN")])).toEqual([
      "CLAUDE_CODE_OAUTH_TOKEN",
      "SLACK_BOT_TOKEN",
    ]);
  });

  it("setup adds every declared name the secret file lacks, empty, keeping values", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const dir = tempDir("sf-setup-declared-");
    writeFileSync(join(dir, "template"), "GITHUB_TOKEN=\n");
    const file = join(dir, "cfg", ".env");
    await ensureSecretFile(file, join(dir, "template"), [n("GITHUB_TOKEN"), n("SLACK_BOT_TOKEN")]);
    expect(readFileSync(file, "utf8")).toBe("GITHUB_TOKEN=\nSLACK_BOT_TOKEN=\n");
  });
});

describe("GitHub off: no GitHub credential is asked for or checked", () => {
  /** The checked-in config with every GitHub plugin off (what setup's "Sync with GitHub? no" writes), `github_auth` kept. */
  const localOnly = (githubAuth: string) => ({
    ...REAL,
    store: { type: "sqlite" },
    auth: "local",
    permissions: { grants: ["static"] },
    plugins: { ...(REAL.plugins as object), source: ["local"], broker: "local", github_auth: githubAuth },
  });
  const GITHUB = ["GITHUB_APP_ID", "GITHUB_TOKEN"];

  for (const githubAuth of ["app", "token"]) {
    it(`github_auth "${githubAuth}": setup does not ask for and doctor does not FAIL on GITHUB_APP_ID or GITHUB_TOKEN`, async () => {
      const loaded = await loadConfig(root(localOnly(githubAuth), "# nothing here yet\n"), { platform: "linux" });
      expect(loaded.config.local_only).toBe(true);
      const needed = neededSecrets(loaded).map((d) => d.name);
      for (const name of GITHUB) expect(needed, name).not.toContain(name);
      const asked = (await secretsToPrompt(neededSecrets(loaded), new MapSecrets({}), [])).map((d) => d.name);
      for (const name of GITHUB) expect(asked, name).not.toContain(name);
      const checks = await doctorChecks(loaded);
      expect(checks.filter((c) => /GITHUB_APP_ID|GITHUB_TOKEN/.test(c.msg))).toEqual([]);
    });
  }

  it("with GitHub on, the selected github_auth plugin's secret is still needed", async () => {
    const loaded = await loadConfig(root({ ...REAL, store: { type: "sqlite" } }, ""), { platform: "linux" });
    expect(neededSecrets(loaded).map((d) => d.name)).toContain("GITHUB_APP_ID");
  });
});

describe("doctor: ANTHROPIC_API_KEY in the shell", () => {
  it("unset is ok and says why that is good; set is a FAIL that says to unset it", async () => {
    const loaded = await loadConfig(root({ ...REAL, store: { type: "sqlite" } }, ""), { platform: "linux" });
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const unset = (await doctorChecks(loaded)).find((c) => c.msg.startsWith("ANTHROPIC_API_KEY"));
    expect(unset).toEqual({ ok: true, msg: "ANTHROPIC_API_KEY not set (good: agents use CLAUDE_CODE_OAUTH_TOKEN)" });
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-not-a-real-key");
    const set = (await doctorChecks(loaded)).find((c) => c.msg.startsWith("ANTHROPIC_API_KEY"));
    expect(set).toEqual({ ok: false, msg: "ANTHROPIC_API_KEY is set in this shell: run `unset ANTHROPIC_API_KEY` (agents must use CLAUDE_CODE_OAUTH_TOKEN)" });
    expect(set!.msg).not.toContain("sk-test");
  });
});
