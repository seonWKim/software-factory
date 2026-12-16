import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/load-config.js";
import { build } from "../src/compose.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { GitHubClient } from "../src/impl/github/github-client.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import type { EgressScanner } from "../src/shared/egress-scanner.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { GitHubAccess } from "../src/interfaces/github-credentials.js";
import { PLUGIN_ROOT, defaultPlugins, findPluginFiles, PLUGIN_KINDS, PLUGINS_KEYS, type PluginKind, REGISTRY, createPlugin } from "../src/plugins.js";
import { fakeRepoLookup } from "./helpers/fakes/config.js";
import { REPO_ROOT, REAL, EXPECTED, DESCRIPTORS, withoutPlugins, pathWithFakeCaffeinate, root as rootWith, context } from "./plugins/support.js";

/** `root` with the passport key startup needs in the secret file. */
const root = (config: Record<string, unknown>): string => rootWith(config, "GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n");

// The macOS Computer checks its permissions with osascript when built, and refuses off macOS
// (src/computer/plugins/macos/macos-build.ts, tested in tests/computer-macos.test.ts). Here, where every descriptor is
// built on any OS, its build is a fake: nothing runs and no System Settings pane opens.
vi.mock("../src/computer/plugins/macos/macos-build.js", () => ({ buildMacosComputer: async () => ({}) }));

async function closeIfStore(kind: PluginKind, x: unknown): Promise<void> {
  if (kind === "store") await (x as FactoryStore).close();
}

describe("plugin registry: defaults", () => {
  it("config without a plugins object resolves to exactly today's implementations", async () => {
    vi.stubEnv("PATH", pathWithFakeCaffeinate());
    const loaded = await loadConfig(root(withoutPlugins()), { platform: "darwin" });
    expect(loaded.plugins).toEqual({
      store: "sqlite",
      sandbox: "noop",
      runner: "claude-code",
      llm: "claude-cli",
      secrets: "env-file",
      egress: "pattern",
      broker: "github",
      storage: "fs",
      source: "github-issues",
      capability: "list-all",
      clock: "system",
      updater: "git-worktree",
      awake: "caffeinate",
      host_metrics: "darwin",
      github_auth: "token",
      network_probe: "http",
      bus: "sql",
      ticks: "time-based",
      engine: "journal",
      tacit: "none",
      // Derived from github-issues, the default source (issue #273).
      forge: "github",
    });
    const ctx = await context(loaded);
    for (const kind of PLUGIN_KINDS) {
      // The calendar list defaults to [] (no source), so nothing is built for it.
      if (kind === "calendar") continue;
      // No schedule action is a default: none is selected, so nothing is built for it.
      if (kind === "schedule_action" || kind === "eval_source" || kind === "activity_source" || kind === "computer" || kind === "step_browser" || kind === "browser" || kind === "path_chooser") {
        expect(loaded.plugins[kind]).toBeUndefined();
        continue;
      }
      const name = loaded.plugins[kind];
      if (name === undefined) throw new Error(`${kind} has no default`);
      const x = await createPlugin(loaded.registry, kind, name, ctx as never);
      // A credential plugin builds its credentials and the one forge client over them.
      if (kind === "github_auth") expect((x as unknown as GitHubAccess).api).toBeInstanceOf(GitHubClient);
      const made = kind === "github_auth" ? (x as unknown as GitHubAccess).credentials : x;
      expect(made, `${kind}=${name}`).toBeInstanceOf(EXPECTED[kind][name]);
      if (kind === "store") expect((x as unknown as { db: unknown }).db).toBeInstanceOf(SqliteDriver);
      await closeIfStore(kind, x);
    }
    await (ctx.store as FactoryStore).close();
  });

  it("the checked-in factory.config.json selects the defaults, except the GitHub App bot, local and Slack intake, the bm25 doc index, the agents-home tacit ledger, the routed schedule action, the chrome activity source and the sandbox pool, leaving awake and host_metrics to the platform", async () => {
    for (const platform of ["darwin", "linux"]) {
      const loaded = await loadConfig(root(REAL), { platform });
      const { store: _s, github_auth, sources, capability, tacit, forge, eval_source, schedule_action, computer, activity_source, path_chooser, sandbox, ...rest } = loaded.plugins;
      expect(sandbox).toBe("pool");
      expect(computer).toBe("macos");
      expect(path_chooser).toBe("macos");
      expect(activity_source).toBe("chrome");
      expect(eval_source).toBe("none");
      expect(schedule_action).toBe("routed");
      expect(github_auth).toBe("app");
      expect(tacit).toBe("agents-home");
      expect(sources).toEqual(["github-issues", "local", "slack"]);
      expect(forge).toBe("github");
      expect(capability).toBe("bm25");
      const { github_auth: _g, capability: _c, tacit: _t, sandbox: _sb, ...defaults } = defaultPlugins(platform);
      expect(rest).toEqual(defaults);
    }
    const { awake: _w, host_metrics: _h, ...fixed } = defaultPlugins("darwin");
    expect(REAL.plugins).toEqual({ ...fixed, github_auth: "app", source: ["github-issues", "local", "slack"], capability: "bm25", tacit: "agents-home", eval_source: "none", schedule_action: "routed", computer: "macos", activity_source: "chrome", path_chooser: "macos", sandbox: "pool" });
  });

  it("awake defaults to caffeinate on macOS and none everywhere else", async () => {
    expect(defaultPlugins("darwin").awake).toBe("caffeinate");
    for (const platform of ["linux", "win32", "freebsd"]) expect(defaultPlugins(platform).awake).toBe("none");
    expect((await loadConfig(root(withoutPlugins()), { platform: "darwin" })).plugins.awake).toBe("caffeinate");
    expect((await loadConfig(root(withoutPlugins()), { platform: "linux" })).plugins.awake).toBe("none");
    expect((await loadConfig(root(REAL), { platform: "linux" })).plugins.awake).toBe("none");
  });

  it("host_metrics defaults to darwin on macOS and none everywhere else", async () => {
    expect(defaultPlugins("darwin").host_metrics).toBe("darwin");
    for (const platform of ["linux", "win32", "freebsd"]) expect(defaultPlugins(platform).host_metrics).toBe("none");
    expect((await loadConfig(root(REAL), { platform: "darwin" })).plugins.host_metrics).toBe("darwin");
    expect((await loadConfig(root(REAL), { platform: "linux" })).plugins.host_metrics).toBe("none");
  });

  it("an explicit plugins.awake wins over the platform default", async () => {
    const cfg = (awake: string) => root({ ...REAL, plugins: { ...(REAL.plugins as object), awake } });
    expect((await loadConfig(cfg("none"), { platform: "darwin" })).plugins.awake).toBe("none");
    expect((await loadConfig(cfg("caffeinate"), { platform: "linux" })).plugins.awake).toBe("caffeinate");
  });
});

describe("plugin registry: every discovered plugin", () => {
  it("every registered name comes from exactly one descriptor file, and every descriptor is registered", () => {
    const registered = PLUGIN_KINDS.flatMap((kind) => Object.keys(REGISTRY[kind].plugins).map((name) => `${kind}/${name}`));
    const described = DESCRIPTORS.map(({ descriptor: d }) => `${d.kind}/${d.name}`);
    expect([...described].sort()).toEqual([...registered].sort());
    expect(new Set(described).size).toBe(described.length);
  });

  for (const { file, descriptor: d } of DESCRIPTORS) {
    describe(`${d.kind} \`${d.name}\` (${file.slice(PLUGIN_ROOT.length + 1)})`, () => {
      it("is registered with its descriptor's factory and secrets", () => {
        expect(REGISTRY[d.kind].plugins[d.name]).toBe(d.create);
        expect(REGISTRY[d.kind].secrets[d.name]).toEqual(d.secrets ?? []);
      });

      it("sits beside its implementation, built with definePlugin", () => {
        const text = readFileSync(file, "utf8");
        expect(text).toMatch(/export default definePlugin\(/);
        const local = [...text.matchAll(/(?:from\s+|import\()"(\.[^"]+)"/g)].map((m) => join(dirname(file), m[1]!));
        // A component's plugin keeps its descriptor in src/impl until plugin-api.ts is a component (M11): a component
        // file importing it would break dependency-direction. Its implementation is then in the component's plugins/.
        const home = (p: string) => p.startsWith(pluginHome(file)) || /[\\/](bus|shared[\\/]ticks)[\\/]plugins[\\/]/.test(p);
        expect(local.filter(home).length, "imports its implementation from its own folder").toBeGreaterThan(0);
      });

      it("builds an object from a full context without running anything", async () => {
        vi.stubEnv("PATH", pathWithFakeCaffeinate());
        // A `slack` block too: the slack source needs its channels to build (it is off in the checked-in config).
        const loaded = await loadConfig(root({ ...REAL, store: { type: "sqlite" }, slack: { channels: ["C0TEST0001"] } }));
        const ctx = await context(loaded);
        const run = () => createPlugin(REGISTRY, d.kind, d.name, ctx as never);
        try {
          const x = await run();
          expect(x).toBeTypeOf("object");
          expect(x).not.toBeNull();
          await closeIfStore(d.kind, x);
        } finally {
          await (ctx.store as FactoryStore).close();
        }
      });

      it("declares well-formed secrets, a valid default, and a guard name that does not mean disabled", () => {
        for (const s of d.secrets ?? []) {
          expect(s.name).toMatch(/^[A-Z][A-Z0-9_]*$/);
          expect(s.purpose.trim()).not.toBe("");
        }
        if (d.kind === "store") expect(d.default).toBeUndefined();
        if (REGISTRY[d.kind].guard) expect(["", "none"]).not.toContain(d.name);
      });
    });
  }
});

/** A plugin's own folder: src/impl/<interface>/ for legacy plugins, else the folder of its descriptor. */
function pluginHome(file: string): string {
  const [top, dir] = file.slice(PLUGIN_ROOT.length + 1).split(/[\\/]/);
  return top === "impl" ? join(PLUGIN_ROOT, "impl", dir!) : dirname(file);
}

/**
 * The classes a descriptor constructs from its own interface's directory (src/impl/<dir>/...), such as
 * SqlFactoryStore and SqliteDriver; shared helpers such as ConsoleLogger come from elsewhere.
 */
function implementationClasses(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const own = pluginHome(file);
  const constructed = new Set([...text.matchAll(/new\s+([A-Z]\w*)/g)].map((m) => m[1]!));
  return [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(\.[^"]+)"/g)]
    .filter((m) => join(dirname(file), m[2]!).startsWith(own))
    .flatMap((m) => m[1]!.split(",").map((x) => x.trim()))
    .filter((name) => constructed.has(name));
}

describe("plugin registry: unknown names fail at startup", () => {
  const configWith = (kind: PluginKind, value: unknown): Record<string, unknown> => {
    if (kind === "store") return { ...REAL, store: { type: value } };
    if (kind === "calendar") return { ...REAL, calendar: [value] };
    if (kind === "browser") return { ...REAL, browser: { backend: value } };
    return { ...REAL, plugins: { ...(REAL.plugins as object), [kind]: value } };
  };

  for (const kind of PLUGIN_KINDS) {
    it(`${kind}: names the interface, the bad value and every available name`, async () => {
      const dir = root(configWith(kind, "no-such-plugin"));
      const err = await loadConfig(dir).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(err).toContain(REGISTRY[kind].interface);
      expect(err).toContain("no-such-plugin");
      for (const name of Object.keys(REGISTRY[kind].plugins)) expect(err).toContain(name);
    });
  }

  it("build() refuses a bad selection too", async () => {
    const loaded = await loadConfig(root({ ...REAL, store: { type: "sqlite" } }));
    const bad = { ...loaded, plugins: { ...loaded.plugins, sandbox: "docker" } };
    await expect(build(bad, { clock: new FakeClock(), repoLookup: fakeRepoLookup })).rejects.toThrow(/unknown Sandbox plugin "docker".*available: .*\bnoop\b/);
  });

  it("unknown keys in the plugins object fail, and store points to its own key", async () => {
    await expect(loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), sandox: "noop" } }))).rejects.toThrow(
      /unknown plugins key "sandox"/,
    );
    await expect(loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), store: "sqlite" } }))).rejects.toThrow(
      /top-level "store" key/,
    );
  });

  it("the removed plugins.test_database key fails at startup as an unknown plugins key", async () => {
    expect(PLUGINS_KEYS).not.toContain("test_database");
    await expect(loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), test_database: "none" } }))).rejects.toThrow(
      /unknown plugins key "test_database"/,
    );
  });

  it('an unknown plugins key keeps the known keys and suggests a close one: "sandox" -> "sandbox"', async () => {
    const err = await loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), sandox: "noop" } })).then(
      () => null,
      (e: Error) => e.message,
    );
    expect(err).toContain('did you mean "sandbox"?');
    for (const k of PLUGINS_KEYS) expect(err).toContain(k);
  });

  it("an unknown plugins key that is not close gets no suggestion", async () => {
    await expect(loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), zzzzzzzz: "x" } }))).rejects.toThrow(
      /^(?!.*did you mean).*unknown plugins key "zzzzzzzz"/s,
    );
  });

  it("every unknown plugins key is reported in one error", async () => {
    const err = await loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), sandox: "noop", runer: "x" } })).then(
      () => null,
      (e: Error) => e.message,
    );
    expect(err).toContain('"sandox"');
    expect(err).toContain('"runer"');
    expect(err).toContain('did you mean "runner"?');
  });

  it("an unknown plugin name keeps every available name and suggests a close one", async () => {
    const sandbox = await loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), sandbox: "nop" } })).then(
      () => null,
      (e: Error) => e.message,
    );
    expect(sandbox).toMatch(/unknown Sandbox plugin "nop".*available: [^;]*\bnoop, pool\b[^;]*; did you mean "noop"\?/);
    const guard = await loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), egress: "patern" } })).then(
      () => null,
      (e: Error) => e.message,
    );
    expect(guard).toMatch(/unknown EgressScanner plugin "patern".*available: pattern; did you mean "pattern"\?/);
    const far = await loadConfig(root({ ...REAL, plugins: { ...(REAL.plugins as object), sandbox: "docker" } })).then(
      () => null,
      (e: Error) => e.message,
    );
    expect(far).not.toContain("did you mean");
  });
});

describe("plugin registry: existing config keys keep working", () => {
  it("store type sqlite gives SqlFactoryStore over SqliteDriver", async () => {
    const loaded = await loadConfig(root({ ...REAL, store: { type: "sqlite" } }));
    expect(loaded.store).toEqual({ type: "sqlite" });
    const built = await build(loaded, { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect(built.store).toBeInstanceOf(SqlFactoryStore);
      expect((built.store as unknown as { db: unknown }).db).toBeInstanceOf(SqliteDriver);
    } finally {
      await built.close();
    }
  });

  it("no store block still means sqlite", async () => {
    const { store: _, ...rest } = REAL;
    expect((await loadConfig(root(rest))).plugins.store).toBe("sqlite");
  });

  it("the registry has no auth kind and no grant descriptor (One owner, phase B of issue #575)", () => {
    expect(PLUGIN_KINDS).not.toContain("auth");
    expect(PLUGINS_KEYS).not.toContain("auth");
    expect(findPluginFiles([PLUGIN_ROOT], /\.grant\.(?:ts|js)$/)).toEqual([]);
  });

  it("every command path gets the one owner check, audited; no auth or grant plugin is built", async () => {
    const built = await build(await loadConfig(root({ ...REAL, store: { type: "sqlite" } })), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      const { d, reader } = built.controller.kernel;
      expect(d.auth).toBeInstanceOf(OwnerAuth);
      expect(reader.auth.owner).toBe(d.auth);
      // The service principals keep their passport checks.
      expect(reader.auth.service).toBe(d.service_auth);
      expect(d.service_auth).toBeTypeOf("function");
      expect(d.outbound_auth).toBeTypeOf("function");
    } finally {
      await built.close();
    }
  });

  it("an authorize call of any origin asks the owner check: other accounts are refused as not_owner", async () => {
    const built = await build(await loadConfig(root({ ...REAL, store: { type: "sqlite" } })), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      const unit = await built.controller.unit("auth");
      expect(await unit.authorize({ provider: "slack", subject: "U1" }, "approve_spec", "wi_1")).toEqual({ refuse: "only the owner may send this command" });
      expect(await unit.authorize({ provider: "github", subject: "7" }, "approve_merge", "wi_1")).toEqual({ refuse: "only the owner may send this command" });
    } finally {
      await built.close();
    }
  });
});

describe("plugin registry: only plugin descriptors construct implementations", () => {
  it("compose.ts, canary.ts and setup.ts call new on none of them", () => {
    const classes = new Set(DESCRIPTORS.flatMap(({ file }) => implementationClasses(file)));
    expect(classes).toContain("SqliteDriver");
    for (const f of ["compose.ts", "canary.ts", "setup.ts"]) {
      const text = readFileSync(join(REPO_ROOT, "src", f), "utf8");
      for (const name of classes) expect(text, `${f}: new ${name}`).not.toMatch(new RegExp(`new\\s+${name}\\b`));
    }
  });
});
