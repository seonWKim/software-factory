import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeRepoLookup } from "../helpers/fakes/config.js";
import { Plugins } from "../../src/plugin-set.js";
import { build } from "../../src/compose.js";
import { loadConfig } from "../../src/load-config.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { EnvFileSecretStore } from "../../src/impl/secrets/env-file-secret-store.js";
import type { SourceAdapter } from "../../src/shared/source-adapter.js";
import { REGISTRY, type SecretDeclaration, declaredSecretNames, withPlugin } from "../../src/plugins.js";
import { doctorChecks } from "../../src/setup.js";
import { tempDir } from "../helpers/temp-dir.js";
import { REAL, n, root } from "../helpers/secret-names-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("env-file store: only declared names", () => {
  const FILE = [
    "GITHUB_APP_ID=gh-value",
    "UNDECLARED_TOKEN=undeclared-value",
    "MYSQL_HOST=db.internal",
    "MYSQL_USER=factory",
    "MYSQL_PASSWORD=mysql-pw-value",
    "",
  ].join("\n");

  it("a key no selected plugin declares is not returned by get and not in valuesForScan", async () => {
    const loaded = await loadConfig(root(REAL, FILE), { platform: "linux" });
    const secrets = await new Plugins(loaded).secrets();
    expect(await secrets.get(n("UNDECLARED_TOKEN"))).toBeNull();
    expect(await secrets.valuesForScan()).not.toContain("undeclared-value");
    expect(await secrets.valuesForScan()).toContain("gh-value");
  });

  it("MYSQL_* keys left in an old secret file are not read: the store stays SQLite, nothing is returned or scanned", async () => {
    const loaded = await loadConfig(root(REAL, FILE), { platform: "linux" });
    expect(loaded.store).toEqual({ type: "sqlite" });
    const secrets = await new Plugins(loaded).secrets();
    for (const k of ["MYSQL_HOST", "MYSQL_USER", "MYSQL_PASSWORD"]) expect(await secrets.get(n(k))).toBeNull();
    const scan = await secrets.valuesForScan();
    expect(scan).not.toContain("db.internal");
    expect(scan).not.toContain("mysql-pw-value");
  });

  it("with no declared names it loads nothing", async () => {
    const dir = tempDir("sf-env-");
    writeFileSync(join(dir, ".env"), FILE);
    const store = new EnvFileSecretStore(join(dir, ".env"));
    expect(await store.valuesForScan()).toEqual([]);
    expect(await store.get(n("GITHUB_TOKEN"))).toBeNull();
  });
});

describe("a plugin brings its own secret (TEST_GATEWAY_TOKEN)", () => {
  const GATEWAY: readonly SecretDeclaration[] = [{ name: n("TEST_GATEWAY_TOKEN"), purpose: "calls the test gateway" }];
  const fakeSource = {} as SourceAdapter;
  const registry = withPlugin(REGISTRY, "source", "test-gateway", () => fakeSource, GATEWAY);
  const config = {
    ...REAL,
    store: { type: "sqlite" },
    auth: "none",
    plugins: { ...(REAL.plugins as object), source: "test-gateway", awake: "none" },
  };

  it("its value is returned by get and appears in valuesForScan", async () => {
    const loaded = await loadConfig(root(config, "TEST_GATEWAY_TOKEN=gateway-value-123\nGITHUB_APP_ID=gh-value\n"), { registry });
    expect(declaredSecretNames(loaded.registry, loaded.plugins).has(n("TEST_GATEWAY_TOKEN"))).toBe(true);
    const secrets = await new Plugins(loaded).secrets();
    expect((await secrets.get(n("TEST_GATEWAY_TOKEN")))?.reveal()).toBe("gateway-value-123");
    expect(await secrets.valuesForScan()).toContain("gateway-value-123");
  });

  it("is not loaded when the plugin is not selected", async () => {
    const loaded = await loadConfig(root({ ...config, plugins: { ...(REAL.plugins as object), awake: "none" } }, "TEST_GATEWAY_TOKEN=gateway-value-123\n"), {
      registry,
    });
    const secrets = await new Plugins(loaded).secrets();
    expect(await secrets.get(n("TEST_GATEWAY_TOKEN"))).toBeNull();
    expect(await secrets.valuesForScan()).not.toContain("gateway-value-123");
  });

  it("missing from the file does not fail startup; doctor reports it as FAIL with a hint to run setup", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const loaded = await loadConfig(root(config, "# nothing here yet\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n"), { registry });
    const built = await build(loaded, { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    await built.close();

    const checks = await doctorChecks(loaded);
    const gateway = checks.find((c) => c.msg.includes("TEST_GATEWAY_TOKEN"));
    expect(gateway).toBeDefined();
    expect(gateway!.ok).toBe(false);
    expect(gateway!.warn).toBeFalsy();
    expect(gateway!.msg).toMatch(/npm run setup/);
    expect(gateway!.msg).toContain("calls the test gateway");
  });
});
