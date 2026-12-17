// The passport key in the secret file (design 08-permissions): the env-file plugin declares SF_PASSPORT_KEY, setup
// writes it and never passport.key, and the migrate passport key step moves an old passport.key into it.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import migrate from "../src/cli/handlers/migrate/migrate.command.js";
import type { CommandContext } from "../src/cli/command.js";
import { PASSPORT_KEY } from "../src/identity/index.js";
import { PASSPORT_KEY_FIX, PASSPORT_KEY_PLAIN, PASSPORT_KEY_STEP, passportKeyCheck } from "../src/impl/secrets/passport-key-step.js";
import { type Loaded, loadConfig } from "../src/load-config.js";
import { Plugins } from "../src/plugin-set.js";
import { declaredSecretNames } from "../src/plugins.js";
import { buildCliWiring } from "../src/cli-wiring.js";
import { type SetupIo, doctorChecks, neededSecrets, secretFileStep } from "../src/setup.js";
import { REAL, n, root } from "./helpers/secret-names-fixture.js";

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const HEX_KEY = /^[0-9a-f]{64}$/;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A loaded config over a throwaway root whose secret file holds `secrets`, and passport.key holding `key` (absent: none). */
async function fixture(secrets: string, key?: string) {
  const dir = root(REAL, secrets);
  copyFileSync(join(import.meta.dirname, "..", ".env.example"), join(dir, ".env.example"));
  const loaded = await loadConfig(dir, { platform: "linux" });
  mkdirSync(loaded.stateDir, { recursive: true });
  const keyFile = join(loaded.stateDir, "passport.key");
  if (key !== undefined) writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
  const secretValue = () => /^SF_PASSPORT_KEY=(.*)$/m.exec(readFileSync(loaded.secretsFile, "utf8"))?.[1] ?? null;
  const keyValue = () => (existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : null);
  const snapshot = () => [existsSync(loaded.secretsFile) ? readFileSync(loaded.secretsFile, "utf8") : null, keyValue()];
  return { loaded, keyFile, secretValue, keyValue, snapshot };
}

async function setup(loaded: Loaded): Promise<string[]> {
  const lines: string[] = [];
  const io = { print: (l: string) => lines.push(l), ask: { yesNo: async () => true } } as unknown as SetupIo;
  const r = await secretFileStep.run({ loaded, github: false, rotate: [] }, io);
  expect(r.ok).toBe(true);
  return lines;
}

/** Runs `npm run migrate <args>` in process against `loaded`; its exit code and printed lines. */
async function runMigrate(loaded: Loaded, args: string[]): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((l: unknown) => void out.push(String(l)));
  const wiring = { passportKeyStep: buildCliWiring().passportKeyStep };
  const ctx = { load: async () => loaded, wiring } as unknown as CommandContext;
  const code = await migrate.run(args, ctx);
  vi.mocked(console.log).mockRestore();
  return { code, out };
}

const pendingOf = async (loaded: Loaded): Promise<string[]> =>
  (JSON.parse((await runMigrate(loaded, ["--status", "--json"])).out[0]!) as { pending: string[] }).pending;

const noKeyIn = (lines: readonly string[], ...keys: (string | null)[]) => {
  for (const k of keys) if (k) for (const l of lines) expect(l).not.toContain(k);
};

describe("setup writes SF_PASSPORT_KEY only", () => {
  it("an empty value: one random 32-byte hex key in SF_PASSPORT_KEY, and no passport.key", async () => {
    const f = await fixture("SF_PASSPORT_KEY=\n");
    const lines = await setup(f.loaded);
    const key = f.secretValue();
    expect(key).toMatch(HEX_KEY);
    expect(existsSync(f.keyFile)).toBe(false);
    expect(readdirSync(f.loaded.stateDir)).not.toContain("passport.key");
    expect(lines).toContain("   made a new passport key in SF_PASSPORT_KEY");
    noKeyIn(lines, key);
    // A second setup changes nothing.
    const before = f.snapshot();
    await setup(f.loaded);
    expect(f.snapshot()).toEqual(before);
  });

  it("an empty value with a passport.key: copies it into SF_PASSPORT_KEY and leaves the file for migrate", async () => {
    const f = await fixture("SF_PASSPORT_KEY=\n", KEY_A);
    const lines = await setup(f.loaded);
    expect(f.secretValue()).toBe(KEY_A);
    expect(f.keyValue()).toBe(KEY_A);
    expect(lines).toContain("   copied passport.key into SF_PASSPORT_KEY");
    noKeyIn(lines, KEY_A);
  });

  it("a set value is left alone, with or without a passport.key", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`);
    await setup(f.loaded);
    expect(f.secretValue()).toBe(KEY_B);
    expect(existsSync(f.keyFile)).toBe(false);
    const g = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`, KEY_A);
    const lines = await setup(g.loaded);
    expect([g.secretValue(), g.keyValue()]).toEqual([KEY_B, KEY_A]);
    expect(lines.join("\n")).toContain("npm run migrate");
    noKeyIn(lines, KEY_A, KEY_B);
  });
});

describe("the migrate passport key step", () => {
  it("--status --json lists the step while passport.key holds a key SF_PASSPORT_KEY lacks, and not once it holds it", async () => {
    const f = await fixture("SF_PASSPORT_KEY=\n", KEY_A);
    expect(await pendingOf(f.loaded)).toContain(PASSPORT_KEY_STEP);
    writeFileSync(f.loaded.secretsFile, `SF_PASSPORT_KEY=${KEY_A}\n`);
    expect(await pendingOf(f.loaded)).not.toContain(PASSPORT_KEY_STEP);
  });

  it("no passport.key: nothing pending, and apply changes nothing", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`);
    expect(await pendingOf(f.loaded)).not.toContain(PASSPORT_KEY_STEP);
    const before = f.snapshot();
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(0);
    expect(f.snapshot()).toEqual(before);
    expect(existsSync(f.keyFile)).toBe(false);
  });

  it("--dry-run prints the step and changes no file", async () => {
    const f = await fixture("SF_PASSPORT_KEY=\n", KEY_A);
    const before = f.snapshot();
    const r = await runMigrate(f.loaded, ["--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.out.some((l) => l.startsWith(`${PASSPORT_KEY_STEP}: pending: would copy passport.key into SF_PASSPORT_KEY`))).toBe(true);
    expect(f.snapshot()).toEqual(before);
    noKeyIn(r.out, KEY_A);
  });

  it("apply copies passport.key into SF_PASSPORT_KEY, reads it back, deletes passport.key and exits 0", async () => {
    const f = await fixture("OTHER=x\nSF_PASSPORT_KEY=\n", KEY_A);
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(0);
    expect(f.secretValue()).toBe(KEY_A);
    expect(existsSync(f.keyFile)).toBe(false);
    expect(readFileSync(f.loaded.secretsFile, "utf8")).toContain("OTHER=x\n");
    expect(r.out).toContain(`${PASSPORT_KEY_STEP}: done: copy passport.key into SF_PASSPORT_KEY, then delete passport.key`);
    noKeyIn(r.out, KEY_A);
    expect(await pendingOf(f.loaded)).not.toContain(PASSPORT_KEY_STEP);
  });

  it("apply deletes a passport.key that SF_PASSPORT_KEY already holds", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_A}\n`, KEY_A);
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(0);
    expect(f.secretValue()).toBe(KEY_A);
    expect(existsSync(f.keyFile)).toBe(false);
  });

  it("different values: pending, and migrate refuses with exit 1 and changes no file", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`, KEY_A);
    const before = f.snapshot();
    expect(await pendingOf(f.loaded)).toContain(PASSPORT_KEY_STEP);
    const dry = await runMigrate(f.loaded, ["--dry-run"]);
    expect(dry.out.some((l) => l.startsWith(`${PASSPORT_KEY_STEP}: pending: would refuse`))).toBe(true);
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(1);
    expect(r.out.some((l) => l.startsWith(`${PASSPORT_KEY_STEP}: refused`))).toBe(true);
    expect(f.snapshot()).toEqual(before);
    expect(await buildCliWiring().passportKeyStep(f.loaded).pending()).toBe(true);
    noKeyIn([...dry.out, ...r.out], KEY_A, KEY_B);
  });

  it("a set value followed by an empty SF_PASSPORT_KEY= line is read as the store loads it: refused, nothing changed", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\nSF_PASSPORT_KEY=\n`, KEY_A);
    const before = f.snapshot();
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(1);
    expect(r.out.some((l) => l.startsWith(`${PASSPORT_KEY_STEP}: refused`))).toBe(true);
    expect(f.snapshot()).toEqual(before);
    noKeyIn(r.out, KEY_A, KEY_B);
  });

  it("no secret file: the step is off, not pending, and holds no update", async () => {
    const f = await fixture("", KEY_A);
    rmSync(f.loaded.secretsFile);
    expect(await pendingOf(f.loaded)).not.toContain(PASSPORT_KEY_STEP);
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(0);
    expect(r.out.some((l) => l.startsWith(`${PASSPORT_KEY_STEP}: off`))).toBe(true);
    expect(existsSync(f.loaded.secretsFile)).toBe(false);
    expect(f.keyValue()).toBe(KEY_A);
  });
});

describe("the declared name, setup's prompt and doctor", () => {
  it("the env-file plugin declares SF_PASSPORT_KEY: the store loads it and scans it", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`);
    expect(declaredSecretNames(f.loaded.registry, f.loaded.plugins).has(n(PASSPORT_KEY))).toBe(true);
    const secrets = await new Plugins(f.loaded).secrets();
    expect((await secrets.get(n(PASSPORT_KEY)))?.reveal()).toBe(KEY_B);
    expect(await secrets.valuesForScan()).toContain(KEY_B);
  });

  it("setup's prompt, the keys it appends and doctor's per-secret checks leave SF_PASSPORT_KEY out", async () => {
    const f = await fixture("");
    expect(neededSecrets(f.loaded, true).map((d) => d.name)).not.toContain(PASSPORT_KEY);
    expect(neededSecrets(f.loaded, false).map((d) => d.name)).not.toContain(PASSPORT_KEY);
  });

  it("doctor prints one SF_PASSPORT_KEY line: ok when the key is set and 32 characters or more, a warn when passport.key differs", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`, KEY_A);
    const on = { enforced: true, why: "" };
    const checks = await doctorChecks(f.loaded, { github: false, sandbox: async () => ({ reads: on, writes: on, network: on }) });
    const lines = checks.filter((c) => c.msg.includes(PASSPORT_KEY));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ ok: false, warn: true, fix: PASSPORT_KEY_FIX.differ, plain: PASSPORT_KEY_PLAIN.differ });
    noKeyIn(checks.map((c) => c.msg), KEY_A, KEY_B);
    writeFileSync(f.loaded.secretsFile, `SF_PASSPORT_KEY=${KEY_A}\n`);
    expect((await passportKeyCheck(f.loaded, PASSPORT_KEY)).ok).toBe(true);
    rmSync(f.keyFile);
    writeFileSync(f.loaded.secretsFile, `SF_PASSPORT_KEY=${"c".repeat(32)}\n`);
    expect((await passportKeyCheck(f.loaded, PASSPORT_KEY)).ok).toBe(true);
  });

  it("an empty or short SF_PASSPORT_KEY is a FAIL, with its own plain sentence and next step; the value never shows", async () => {
    const unsaved = await passportKeyCheck((await fixture("", KEY_A)).loaded, PASSPORT_KEY);
    expect(unsaved).toMatchObject({ ok: false, fix: PASSPORT_KEY_FIX.unsaved, plain: PASSPORT_KEY_PLAIN.unsaved });
    expect(unsaved.warn).toBeUndefined();
    noKeyIn([unsaved.msg, unsaved.fix ?? "", unsaved.plain ?? ""], KEY_A);
    const none = await passportKeyCheck((await fixture("")).loaded, PASSPORT_KEY);
    expect(none).toMatchObject({ ok: false, fix: PASSPORT_KEY_FIX.none, plain: PASSPORT_KEY_PLAIN.none });
    expect(none.warn).toBeUndefined();
    const shortKey = "d".repeat(31);
    const short = await passportKeyCheck((await fixture(`SF_PASSPORT_KEY=${shortKey}\n`)).loaded, PASSPORT_KEY);
    expect(short).toMatchObject({ ok: false, plain: PASSPORT_KEY_PLAIN.short });
    noKeyIn([short.msg, short.fix ?? "", short.plain ?? ""], shortKey);
  });
});
