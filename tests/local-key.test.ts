import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCAL_KEY_FILE, PASSPORT_KEY } from "../src/identity/index.js";
import { ensurePassportKey } from "../src/identity/plugins/local/local-key.js";
import { parseEnvFile } from "../src/impl/secrets/env-file-secret-store.js";
import { tempDir } from "./helpers/temp-dir.js";

// Setup's passport key step (design 08-permissions): identity reads SF_PASSPORT_KEY from the SecretStore, but setup
// still writes passport.key in step with it, once, with mode 0600, and never over a key.

/** A state folder and a secret file holding `secretText`; `writes` records each value written to the secret file. */
async function places(secretText: string) {
  const dir = tempDir("sf-local-key-");
  const at = { stateDir: join(dir, "state"), secretsFile: join(dir, "secrets.env") };
  await writeFile(at.secretsFile, secretText, { mode: 0o600 });
  const writes: string[] = [];
  const writeSecret = async (value: string): Promise<void> => {
    writes.push(value);
    await writeFile(at.secretsFile, `${await readFile(at.secretsFile, "utf8")}${PASSPORT_KEY}=${value}\n`);
  };
  const keyFile = join(at.stateDir, LOCAL_KEY_FILE);
  const ensure = () => ensurePassportKey(at, PASSPORT_KEY, writeSecret, parseEnvFile, () => {});
  return { at, writes, keyFile, ensure };
}

describe("setup's passport key step", () => {
  it("writes passport.key once, with mode 0600, holding the secret file's new key", async () => {
    const p = await places("OTHER=x\n");
    await p.ensure();
    await p.ensure();
    expect(p.writes).toHaveLength(1);
    expect(p.writes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect((await readFile(p.keyFile, "utf8")).trim()).toBe(p.writes[0]);
    expect((await stat(p.keyFile)).mode & 0o777).toBe(0o600);
    expect(await readdir(p.at.stateDir)).toEqual([LOCAL_KEY_FILE]);
  });

  it("writes passport.key from a key the secret file already holds", async () => {
    const key = "cd".repeat(32);
    const p = await places(`${PASSPORT_KEY}=${key}\n`);
    await p.ensure();
    expect(p.writes).toEqual([]);
    expect((await readFile(p.keyFile, "utf8")).trim()).toBe(key);
    expect((await stat(p.keyFile)).mode & 0o777).toBe(0o600);
  });

  it("never overwrites a passport.key, nor the secret file's key", async () => {
    const p = await places(`${PASSPORT_KEY}=${"cd".repeat(32)}\n`);
    await p.ensure();
    const kept = "ef".repeat(32);
    await writeFile(p.keyFile, `${kept}\n`);
    await p.ensure();
    expect(p.writes).toEqual([]);
    expect((await readFile(p.keyFile, "utf8")).trim()).toBe(kept);
    expect(await readFile(p.at.secretsFile, "utf8")).toBe(`${PASSPORT_KEY}=${"cd".repeat(32)}\n`);
  });
});
