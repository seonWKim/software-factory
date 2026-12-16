// The passport key in the secret file, phase 1 (design 08-permissions): the env-file plugin declares SF_PASSPORT_KEY,
// setup makes or copies it, and the migrate passport key step keeps it and passport.key in step.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import migrate from "../src/cli/handlers/migrate/migrate.command.js";
import type { CommandContext } from "../src/cli/command.js";
import { PASSPORT_KEY } from "../src/identity/index.js";
import { PASSPORT_KEY_PLAIN, PASSPORT_KEY_STEP, passportKeyCheck } from "../src/identity/plugins/local/local-key.js";
import { parseEnvFile } from "../src/impl/secrets/env-file-secret-store.js";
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

const noKeyIn = (lines: readonly string[], ...keys: (string | null)[]) => {
  for (const k of keys) if (k) for (const l of lines) expect(l).not.toContain(k);
};

describe("setup keeps the secret file and passport.key in step", () => {
  it("neither holds a key: one random 32-byte hex key in SF_PASSPORT_KEY and passport.key (0600)", async () => {
    const f = await fixture("SF_PASSPORT_KEY=\n");
    const lines = await setup(f.loaded);
    const key = f.secretValue();
    expect(key).toMatch(HEX_KEY);
    expect(f.keyValue()).toBe(key);
    expect(statSync(f.keyFile).mode & 0o777).toBe(0o600);
    noKeyIn(lines, key);
    // A second setup changes nothing.
    const before = f.snapshot();
    await setup(f.loaded);
    expect(f.snapshot()).toEqual(before);
  });

  it("passport.key alone: left unchanged, and no key written to the secret file", async () => {
    const f = await fixture("", KEY_A);
    const lines = await setup(f.loaded);
    expect(f.keyValue()).toBe(KEY_A);
    expect(f.secretValue() ?? "").toBe("");
    expect(lines.join("\n")).toContain("npm run migrate");
    noKeyIn(lines, KEY_A);
  });

  it("SF_PASSPORT_KEY alone: passport.key written from it (0600)", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`);
    await setup(f.loaded);
    expect(f.keyValue()).toBe(KEY_B);
    expect(f.secretValue()).toBe(KEY_B);
    expect(statSync(f.keyFile).mode & 0o777).toBe(0o600);
  });

  it("different values: setup overwrites neither", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`, KEY_A);
    await setup(f.loaded);
    expect([f.secretValue(), f.keyValue()]).toEqual([KEY_B, KEY_A]);
  });
});

describe("the migrate passport key step", () => {
  it("--status --json lists the step in pending while the two differ, and not once they agree", async () => {
    const f = await fixture("SF_PASSPORT_KEY=\n", KEY_A);
    const status = await runMigrate(f.loaded, ["--status", "--json"]);
    expect(status.code).toBe(0);
    expect((JSON.parse(status.out[0]!) as { pending: string[] }).pending).toContain(PASSPORT_KEY_STEP);
    writeFileSync(f.loaded.secretsFile, `SF_PASSPORT_KEY=${KEY_A}\n`);
    const agreed = await runMigrate(f.loaded, ["--status", "--json"]);
    expect((JSON.parse(agreed.out[0]!) as { pending: string[] }).pending).not.toContain(PASSPORT_KEY_STEP);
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

  it("apply copies passport.key into SF_PASSPORT_KEY, reads it back and exits 0", async () => {
    const f = await fixture("OTHER=x\nSF_PASSPORT_KEY=\n", KEY_A);
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(0);
    expect(f.secretValue()).toBe(KEY_A);
    expect(f.keyValue()).toBe(KEY_A);
    expect(readFileSync(f.loaded.secretsFile, "utf8")).toContain("OTHER=x\n");
    expect(r.out).toContain(`${PASSPORT_KEY_STEP}: done: copy passport.key into SF_PASSPORT_KEY; both hold the same key`);
    noKeyIn(r.out, KEY_A);
  });

  it("apply writes passport.key (0600) from SF_PASSPORT_KEY when only the secret file holds it", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`);
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(0);
    expect(f.keyValue()).toBe(KEY_B);
    expect(statSync(f.keyFile).mode & 0o777).toBe(0o600);
  });

  it("apply makes one new key in both when neither holds one", async () => {
    const f = await fixture("SF_PASSPORT_KEY=\n");
    const r = await runMigrate(f.loaded, ["--no-drain"]);
    expect(r.code).toBe(0);
    expect(f.secretValue()).toMatch(HEX_KEY);
    expect(f.keyValue()).toBe(f.secretValue());
    noKeyIn(r.out, f.keyValue());
  });

  it("different values: pending, and migrate refuses with exit 1 and changes no file", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`, KEY_A);
    const before = f.snapshot();
    const status = await runMigrate(f.loaded, ["--status", "--json"]);
    expect((JSON.parse(status.out[0]!) as { pending: string[] }).pending).toContain(PASSPORT_KEY_STEP);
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
    const status = await runMigrate(f.loaded, ["--status", "--json"]);
    expect((JSON.parse(status.out[0]!) as { pending: string[] }).pending).not.toContain(PASSPORT_KEY_STEP);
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

  it("doctor prints one SF_PASSPORT_KEY line: ok when both agree, else a FAIL naming npm run migrate, never a value", async () => {
    const f = await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`, KEY_A);
    const on = { enforced: true, why: "" };
    const checks = await doctorChecks(f.loaded, { github: false, sandbox: async () => ({ reads: on, writes: on, network: on }) });
    const lines = checks.filter((c) => c.msg.includes(PASSPORT_KEY));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ ok: false, fix: "run npm run migrate" });
    noKeyIn(checks.map((c) => c.msg), KEY_A, KEY_B);
    writeFileSync(f.loaded.secretsFile, `SF_PASSPORT_KEY=${KEY_A}\n`);
    expect(await passportKeyCheck(f.loaded, PASSPORT_KEY, parseEnvFile)).toMatchObject({ ok: true, msg: "SF_PASSPORT_KEY and passport.key hold the same key" });
  });

  it("a secret file with no SF_PASSPORT_KEY value is a Warning, not a failure; the key never shows", async () => {
    const f = await fixture("", KEY_A);
    const check = await passportKeyCheck(f.loaded, PASSPORT_KEY, parseEnvFile);
    expect(check).toMatchObject({ ok: false, warn: true, fix: "run npm run migrate" });
    expect(check.plain).toBeTruthy();
    noKeyIn([check.msg, check.plain ?? ""], KEY_A, KEY_B);
  });

  it("a missing side is a Warning with its own sentence; only two keys that differ say the copies differ", async () => {
    const noFile = await passportKeyCheck((await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`)).loaded, PASSPORT_KEY, parseEnvFile);
    expect(noFile).toMatchObject({ ok: false, warn: true, fix: "run npm run migrate", plain: PASSPORT_KEY_PLAIN.noFile });
    noKeyIn([noFile.msg, noFile.plain ?? ""], KEY_A, KEY_B);
    const none = await passportKeyCheck((await fixture("")).loaded, PASSPORT_KEY, parseEnvFile);
    expect(none).toMatchObject({ ok: false, warn: true, fix: "run npm run migrate", plain: PASSPORT_KEY_PLAIN.none });
    const differ = await passportKeyCheck((await fixture(`SF_PASSPORT_KEY=${KEY_B}\n`, KEY_A)).loaded, PASSPORT_KEY, parseEnvFile);
    expect(differ).toMatchObject({ ok: false, fix: "run npm run migrate", plain: PASSPORT_KEY_PLAIN.differ });
    expect(differ.warn).toBeFalsy();
  });
});
