// Plugin registry: guards cannot be disabled, integrations switch at runtime, guards can be switched.
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { Plugins } from "../../src/plugin-set.js";
import { build } from "../../src/compose.js";
import type { WorkerDeps } from "../../src/worker/index.js";
import { PassportToolBroker } from "../../src/impl/broker/passport-broker.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import type { EgressScanner, ScanResult } from "../../src/shared/egress-scanner.js";
import type { Secret, SecretName, SecretStore } from "../../src/shared/secret-store.js";
import type { ToolBroker, ToolDescriptor, ToolResult } from "../../src/shared/tool-broker.js";
import { type Contexts, type PluginKind, REGISTRY, type Registry, INTEGRATION_KINDS, withPlugin } from "../../src/plugins.js";
import { fakeRepoLookup } from ".././helpers/fakes/config.js";
import { REAL, GUARDS, root, MapSecrets } from "./support.js";

describe("plugin registry: guards cannot be disabled", () => {
  const DISABLING: [string, unknown][] = [
    ["omitted", undefined],
    ["null", null],
    ["false", false],
    ["empty string", ""],
    ["none", "none"],
    ["a non-name", 0],
  ];
  for (const guard of GUARDS) {
    for (const [label, value] of DISABLING) {
      it(`${guard}: ${label}`, async () => {
        const plugins: Record<string, unknown> = { ...(REAL.plugins as object) };
        if (value === undefined) delete plugins[guard];
        else plugins[guard] = value;
        const err = await loadConfig(root({ ...REAL, plugins })).then(
          () => null,
          (e: Error) => e.message,
        );
        expect(err).toContain(REGISTRY[guard].interface);
        expect(err).toMatch(/is a guard and cannot be disabled/);
        expect(err).toContain("docs/architecture.md §5");
      });
    }
  }

  it("an empty plugins object selects no guard, so it fails", async () => {
    await expect(loadConfig(root({ ...REAL, plugins: {} }))).rejects.toThrow(/cannot be disabled/);
  });

  it("a guard plugin cannot be registered under a disabling name", () => {
    expect(() => withPlugin(REGISTRY, "secrets", "none", () => new MapSecrets())).toThrow(/means disabled/);
  });
});

describe("plugin registry: integrations switch at runtime, and nothing else does", () => {
  // The interfaces the owner may switch from the dashboard (design 08-settings). Adding one here is a reviewed choice;
  // a guard never joins it.
  const ALLOWED_INTEGRATIONS: readonly PluginKind[] = ["tacit", "eval_source", "activity_source"];

  it("marks tacit (TacitLedger), eval_source (SkillEvalSource) and activity_source (ActivitySource) as integrations", () => {
    expect(INTEGRATION_KINDS).toContain("tacit");
    expect(REGISTRY.tacit.interface).toBe("TacitLedger");
    expect(INTEGRATION_KINDS).toContain("eval_source");
    expect(REGISTRY.eval_source.interface).toBe("SkillEvalSource");
    expect(INTEGRATION_KINDS).toContain("activity_source");
    expect(REGISTRY.activity_source.interface).toBe("ActivitySource");
  });

  it("marks no other interface, and never a guard (SecretStore, EgressScanner, ToolBroker)", () => {
    for (const kind of INTEGRATION_KINDS) expect(ALLOWED_INTEGRATIONS, kind).toContain(kind);
    for (const guard of GUARDS) {
      expect(REGISTRY[guard].guard, guard).toBe(true);
      expect(INTEGRATION_KINDS, guard).not.toContain(guard);
    }
    expect(GUARDS.map((g) => REGISTRY[g].interface).sort()).toEqual(["EgressScanner", "SecretStore", "ToolBroker"]);
  });
});

describe("plugin registry: guards can be switched", () => {
  /** MapSecrets with a 40-character SF_PASSPORT_KEY, so Identity starts. */
  class TestSecrets extends MapSecrets {
    override async get(name: SecretName): Promise<Secret | null> {
      return name === "SF_PASSPORT_KEY" ? { name, reveal: () => "k".repeat(40), toJSON: () => `[secret ${name}]` } : super.get(name);
    }
  }
  class TestScanner implements EgressScanner {
    async scan(): Promise<ScanResult> {
      return { clean: true };
    }
  }
  class TestBroker implements ToolBroker {
    listTools(): ToolDescriptor[] {
      return [];
    }
    allTools(): ToolDescriptor[] {
      return [];
    }
    async call(): Promise<ToolResult> {
      return { ok: true, content: null };
    }
  }

  it("build() wires the selected test-only SecretStore, EgressScanner and ToolBroker", async () => {
    const made: { secrets?: SecretStore; scanner?: EgressScanner; broker?: ToolBroker; brokerCtx?: Contexts["broker"] } = {};
    let registry: Registry = REGISTRY;
    registry = withPlugin(registry, "secrets", "test-secrets", () => (made.secrets = new TestSecrets()));
    registry = withPlugin(registry, "egress", "test-egress", () => (made.scanner = new TestScanner()));
    registry = withPlugin(registry, "broker", "test-broker", (c) => {
      made.brokerCtx = c;
      return (made.broker = new TestBroker());
    });
    const dir = root({
      ...REAL,
      store: { type: "sqlite" },
      plugins: { ...(REAL.plugins as object), secrets: "test-secrets", egress: "test-egress", broker: "test-broker" },
    });
    const loaded = await loadConfig(dir, { registry });
    const built = await build(loaded, { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect(made.secrets).toBeInstanceOf(TestSecrets);
      expect(built.secrets).toBe(made.secrets);
      const w = (built.worker as unknown as { d: WorkerDeps }).d;
      expect(w.scanner).toBe(made.scanner);
      // Behind the run passport guard (M9).
      expect(w.broker).toBeInstanceOf(PassportToolBroker);
      expect((w.broker as PassportToolBroker).inner).toBe(made.broker);
      // The other plugins get the swapped guards, not the built-in ones.
      expect((w.runner as unknown as { opts: { secrets: unknown } }).opts.secrets).toBe(made.secrets);
      expect(made.brokerCtx?.secrets).toBe(made.secrets);
      expect(made.brokerCtx?.scanner).toBe(made.scanner);
      expect(made.brokerCtx?.store).toBe(built.store);
      expect(built.controller.kernel.d.store).toBe(built.store);
    } finally {
      await built.close();
    }
  });

  it("Plugins (canary and setup) resolve through the same registry and selection", async () => {
    let registry: Registry = REGISTRY;
    const secrets = new MapSecrets();
    registry = withPlugin(registry, "secrets", "test-secrets", () => secrets);
    const loaded = await loadConfig(
      root({ ...REAL, plugins: { ...(REAL.plugins as object), secrets: "test-secrets" } }),
      { registry },
    );
    const p = new Plugins(loaded, { extraScanValues: ["sf-canary-x"] });
    expect(await p.secrets()).toBe(secrets);
    expect(await p.scanner(secrets)).toBeInstanceOf(PatternEgressScanner);
    expect(p.base.extraScanValues).toEqual(["sf-canary-x"]);
  });
});
