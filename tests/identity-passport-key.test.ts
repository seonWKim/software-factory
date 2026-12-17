import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startProcessIdentity } from "../src/compose.js";
import * as identity from "../src/identity/index.js";
import { PASSPORT_KEY, type SecretProvider, startIdentity } from "../src/identity/index.js";
import { KEY_NOT_SAVED } from "../src/identity/passport/keys.js";
import { loadConfig } from "../src/load-config.js";
import { Plugins } from "../src/plugin-set.js";
import { TimeBasedTickGenerator } from "../src/shared/ticks/plugins/time-based/time-based-tick-generator.js";
import { newStore } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

// Identity signs with the SecretStore's SF_PASSPORT_KEY (design 08-permissions, Key): startIdentity loads it at
// startup, after the passport service's first tick, and fails with its ticks stopped when the key is missing (a plain
// refusal naming npm run migrate, design 09-health) or shorter than 32 characters. It reads and writes no passport.key file.

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A SecretStore holding `value` under SF_PASSPORT_KEY (none for null), recording every name asked for. */
function secretsWith(value: string | null): SecretProvider & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    get: async (name) => {
      asked.push(name);
      return name === PASSPORT_KEY && value !== null ? { reveal: () => value } : null;
    },
  };
}

/** The tick generator's runs, each with its signal and whether it has finished. */
function watchTicks() {
  const runs: { signal: AbortSignal; finished: boolean }[] = [];
  const original = TimeBasedTickGenerator.prototype.run;
  vi.spyOn(TimeBasedTickGenerator.prototype, "run").mockImplementation(async function (this: TimeBasedTickGenerator, signal: AbortSignal) {
    const run = { signal, finished: false };
    runs.push(run);
    await original.call(this, signal);
    run.finished = true;
  });
  return runs;
}

describe("startIdentity's passport key", () => {
  it("is SF_PASSPORT_KEY from the SecretStore, loaded at startup", async () => {
    const { store } = await newStore();
    const secrets = secretsWith("k".repeat(40));
    const runtime = await startIdentity({ db: store.db, secrets });
    try {
      expect(secrets.asked).toContain("SF_PASSPORT_KEY");
    } finally {
      await runtime.stop();
    }
  });

  it("a missing key fails startup with the plain refusal naming npm run migrate, its ticks stopped", async () => {
    const runs = watchTicks();
    const { store } = await newStore();
    await expect(startIdentity({ db: store.db, secrets: secretsWith(null) })).rejects.toThrow(KEY_NOT_SAVED);
    expect(runs).toEqual([expect.objectContaining({ finished: true })]);
    expect(runs[0]!.signal.aborted).toBe(true);
  });

  it("a key shorter than 32 characters fails startup naming SF_PASSPORT_KEY, its ticks stopped", async () => {
    const runs = watchTicks();
    const { store } = await newStore();
    await expect(startIdentity({ db: store.db, secrets: secretsWith("k".repeat(31)) })).rejects.toThrow(
      /SF_PASSPORT_KEY is shorter than 32 characters/,
    );
    expect(runs).toEqual([expect.objectContaining({ finished: true })]);
    expect(runs[0]!.signal.aborted).toBe(true);
  });

  it("is checked after the passport service's first tick", async () => {
    const { store } = await newStore();
    const order: string[] = [];
    const ready = vi.spyOn(identity.PassportService.prototype, "ready");
    ready.mockImplementation(async function (this: identity.PassportService) {
      order.push("ready");
    });
    const secrets: SecretProvider = { get: async () => (order.push("key"), { reveal: () => "k".repeat(40) }) };
    const runtime = await startIdentity({ db: store.db, secrets });
    await runtime.stop();
    expect(order.slice(0, 2)).toEqual(["ready", "key"]);
  });

  it("the local-key module no longer exports a key-file provider", () => {
    expect("localKeyFile" in identity).toBe(false);
  });
});

describe("a process's Identity on the env-file SecretStore", () => {
  /** A factory root whose secret file holds `secretLines`; its state folder is `state`. */
  function root(secretLines: string): string {
    const real = JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")) as Record<string, unknown>;
    const dir = tempDir("sf-passport-key-");
    mkdirSync(join(dir, "prompts"));
    for (const p of ["triage", "implement", "review", "resolve"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
    const plugins = { ...(real.plugins as object), awake: "none", updater: "none", source: ["local"], broker: "local" };
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...real, plugins, store: { type: "sqlite" }, state_dir: "state", worktrees_dir: "wt" }));
    writeFileSync(join(dir, "secrets.env"), secretLines, { mode: 0o600 });
    vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets.env"));
    return dir;
  }

  async function start(secretLines: string) {
    const loaded = await loadConfig(root(secretLines));
    mkdirSync(loaded.stateDir, { recursive: true });
    const { store, clock } = await newStore();
    const secrets = await new Plugins(loaded).secrets();
    return { loaded, run: () => startProcessIdentity(store, clock, secrets) };
  }

  it("signs with the secret file's key and creates no passport.key", async () => {
    const { loaded, run } = await start(`SF_PASSPORT_KEY=${"ab".repeat(32)}\n`);
    const runtime = await run();
    await runtime.stop();
    expect(existsSync(join(loaded.stateDir, "passport.key"))).toBe(false);
  });

  it("with no key in the secret file, fails with the plain refusal and creates no passport.key", async () => {
    const { loaded, run } = await start("OTHER=x\n");
    await expect(run()).rejects.toThrow(KEY_NOT_SAVED);
    expect(existsSync(join(loaded.stateDir, "passport.key"))).toBe(false);
  });
});
