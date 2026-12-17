// Shared setup of the model-credential tests: an empty secret file, a store, a controller and two workers.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelCredentialCheck } from "../../src/compose.js";
import type { FactoryConfig } from "../../src/shared/config-types.js";
import type { WorkerId } from "../../src/shared/types.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import { EnvFileSecretStore } from "../../src/impl/secrets/env-file-secret-store.js";
import { declaredSecretNames, type Selection } from "../../src/plugin-api.js";
import { REGISTRY } from "../../src/plugins.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { HealthMonitor } from "../../src/ui/health.js";
import { type ApiDeps, respond } from "../../src/ui/server.js";
import { Worker } from "../../src/worker/index.js";
import { whyText } from "../../web/src/lib/format.js";
import { FakeBroker } from "./fakes/broker.js";
import { alice, config as baseConfig, issueRef, prompts, recordingLog, triageSpec } from "./fakes/config.js";
import { FakeForge } from "./fakes/forge.js";
import { FakeAuth, FakeRunner, FakeSandbox, MemoryStorage } from "./fakes/runner.js";
import { FakeSource } from "./fakes/source.js";
import { newStore } from "./store.js";
import { requestThenTick } from "./request-then-tick.js";

const dirs: string[] = [];

/** Removes the temp dirs the factories made; each test file calls it in its afterEach. */
export function cleanupModelCredentialDirs(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** A secret-like value built from parts, so no literal credential sits in the repository. */
export const TOKEN = ["sk", "ant", "oat01", "x".repeat(24)].join("-");
export const SELECTION = { runner: "claude-code" } as Selection;

export async function factory() {
  const dir = mkdtempSync(join(tmpdir(), "sf-model-credential-"));
  dirs.push(dir);
  const file = join(dir, ".env");
  writeFileSync(file, "", { mode: 0o600 }); // an empty secret file, never the owner's
  const clock = new FakeClock();
  const secrets = new EnvFileSecretStore(file, declaredSecretNames(REGISTRY, SELECTION), [], () => clock.now().getTime());
  const check = modelCredentialCheck({ registry: REGISTRY, plugins: SELECTION }, secrets)!;
  const config: FactoryConfig = { ...baseConfig, dials: { spec_gate_min_tier: 3, auto_merge_max_tier: 0 } };
  const { store } = await newStore(clock);
  const source = new FakeSource();
  const runner = new FakeRunner({ triage: () => ({ output: triageSpec }) });
  const log = recordingLog();
  const scanner = new PatternEgressScanner(() => secrets.valuesForScan());
  const controller = new ControllerRole({ store, source, forge: new FakeForge(), auth: new FakeAuth(), clock, config, log, scanner, repeated_failure_rule: false });
  const worker = (id: string) =>
    new Worker({
      id: id as WorkerId, store, sandbox: new FakeSandbox(), runner, broker: new FakeBroker(), storage: new MemoryStorage(),
      clock, config, prompts, log, scanner, toolEnv: {}, awake: new NoKeepAwake(),
      modelCredential: async () => (await check()) === null,
    });
  const [w1, w2] = [worker("w1"), worker("w2")];
  source.queue.push({ kind: "item_requested", source: issueRef(1), requester: alice, title: "t", body: "b" });
  await controller.tickIntake();
  const item = (await store.getWorkItemBySource("github_issue", issueRef(1).id))!;
  /** One tick of each worker, then the controller applies what they stored. */
  const tick = async () => {
    await requestThenTick(store, clock, () => w1.tick());
    await requestThenTick(store, clock, () => w2.tick());
    await controller.tickRuns();
  };
  const d: ApiDeps = { store, scanner, clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock) };
  const get = async <T>(url: string) => JSON.parse((await respond(d, { method: "GET", url, host: "127.0.0.1:4310" })).body) as T;
  const overview = () => get<{ needs_you: number; system_actions: { code: string; text: string; command: string }[] }>("/api/v1/overview");
  const row = async () => (await get<{ items: { id: string; why: Parameters<typeof whyText>[0] }[] }>("/api/v1/items")).items.find((r) => r.id === item.id)!;
  return { dir, file, clock, store, runner, log, item, tick, d, overview, row, check };
}
