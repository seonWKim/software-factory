// The solo passport key (RFC 0015 §8 "Solo vs enterprise"): one random key in the state folder, made on first use
// with mode 0600 and denied to agents (compose's deny_paths). Every process on this machine (CLI, UI, controller,
// worker) signs and verifies with it. Enterprise replicas take a shared key from the SecretStore instead.
// Phase 1 of moving the key into the secret file (design 08-permissions): the passport key step keeps the secret
// file's line and the key file in step; identity still reads the key file.

import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SecretProvider } from "../../passport/keys.js";

export const LOCAL_KEY_FILE = "passport.key";

/** The passport key step's name in `migrate --status --json`'s pending list. */
export const PASSPORT_KEY_STEP = "passport key";

/** A new random 32-byte key, as 64 hex characters. */
const newPassportKey =(): string => randomBytes(32).toString("hex");

/** What the two sources hold. `secretFile`: the secret file exists. An empty value is null. */
export interface KeySources {
  secretFile: boolean;
  key: string | null;
  secret: string | null;
}

/**
 * The passport key step between the key file and the secret file's `name=` line. Nothing it prints holds a key.
 */
export interface PassportKeyStep {
  /** PASSPORT_KEY_STEP: its name in the pending list. */
  readonly name: string;
  read(): Promise<KeySources>;
  /** True when the secret file exists and the two sources do not hold the same non-empty value. */
  pending(): Promise<boolean>;
  /** Writes `value` to the key file: created whole and linked into place (mode 0600), never over a key. */
  writeKeyFile(value: string): Promise<void>;
  /**
   * `npm run migrate`: copies the missing side (a new key when neither holds one), reads the copy back and exits 0
   * only when both hold the same value. Different values: exit 1, nothing written. `status` and `dry-run` write
   * nothing. No secret file: off.
   */
  run(mode: "status" | "dry-run" | "apply", print: (line: string) => void): Promise<number>;
}

/** The key file at `path` as a SecretProvider for `name`, created once, and its step against a secret file. */
export interface LocalKeyFile extends SecretProvider {
  step(secretsFile: string): PassportKeyStep;
}

/** Null for a missing file; the trimmed text otherwise ("" for an empty one). */
async function readOrNull(path: string): Promise<string | null> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Written whole under a temporary name, then linked into place: a process that loses the race never reads a half-written file. */
async function linkKey(path: string, value: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, `${value}\n`, { mode: 0o600, flag: "wx" });
  try {
    await link(tmp, path).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
  } finally {
    await unlink(tmp);
  }
}

/** The last non-empty `name=` value in an env file's text (quotes removed), or null. */
function secretValue(text: string, name: string): string | null {
  let value: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line.startsWith(`${name}=`)) continue;
    const v = line.slice(name.length + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    value = v || null;
  }
  return value;
}

/** Replaces or appends `name=value` in the secret file, keeping every other line. Atomic rename, mode 600. */
async function writeSecretLine(file: string, name: string, value: string): Promise<void> {
  const lines = (await readFile(file, "utf8")).split("\n");
  const i = lines.findIndex((l) => l.replace(/^export\s+/, "").startsWith(`${name}=`));
  if (i >= 0) lines[i] = `${name}=${value}`;
  else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${name}=${value}`);
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, lines.join("\n"), { mode: 0o600 });
  await rename(tmp, file);
}

/** A SecretProvider for `name` backed by the key file at `path`, created once (an atomic link into place, so two processes agree). */
export function localKeyFile(path: string, name: string): LocalKeyFile {
  const read = async (): Promise<string> => (await readFile(path, "utf8")).trim();
  return {
    async get(asked) {
      if (asked !== name) return null;
      let material: string;
      try {
        material = await read();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        await linkKey(path, newPassportKey());
        material = await read();
      }
      return { reveal: () => material };
    },
    step: (secretsFile) => passportKeyStep(path, name, secretsFile),
  };
}

function passportKeyStep(path: string, name: string, secretsFile: string): PassportKeyStep {
  const read = async (): Promise<KeySources> => {
    const text = await readOrNull(secretsFile);
    return { secretFile: text !== null, key: (await readOrNull(path)) || null, secret: text === null ? null : secretValue(text, name) };
  };
  const writeKeyFile = async (value: string): Promise<void> => {
    // An empty key file holds no key: it is replaced; a non-empty one never is.
    if ((await readOrNull(path)) === "") await unlink(path);
    await linkKey(path, value);
  };
  return {
    name: PASSPORT_KEY_STEP,
    read,
    async pending() {
      const s = await read();
      return s.secretFile && !(s.key !== null && s.key === s.secret);
    },
    writeKeyFile,
    async run(mode, print) {
      const s = await read();
      if (!s.secretFile) {
        print(`${PASSPORT_KEY_STEP}: off (no secret file at ${secretsFile}; run npm run setup)`);
        return 0;
      }
      if (s.key !== null && s.secret !== null) {
        if (s.key === s.secret) {
          print(`${PASSPORT_KEY_STEP}: ${LOCAL_KEY_FILE} and ${name} hold the same key`);
          return 0;
        }
        print(`${PASSPORT_KEY_STEP}: refused: ${LOCAL_KEY_FILE} and ${name} hold different keys; nothing changed. The factory signs with ${LOCAL_KEY_FILE}: empty the ${name}= line in ${secretsFile}, then run npm run migrate again`);
        return 1;
      }
      const what = s.key !== null ? `copy ${LOCAL_KEY_FILE} into ${name}` : s.secret !== null ? `write ${LOCAL_KEY_FILE} from ${name}` : `make a new key in ${name} and ${LOCAL_KEY_FILE}`;
      if (mode !== "apply") {
        print(`${PASSPORT_KEY_STEP}: pending: ${mode === "dry-run" ? "would " : ""}${what}`);
        return 0;
      }
      const value = s.key ?? s.secret ?? newPassportKey();
      if (s.secret === null) await writeSecretLine(secretsFile, name, value);
      if (s.key === null) await writeKeyFile(value);
      const after = await read();
      if (after.key !== value || after.secret !== value) {
        print(`${PASSPORT_KEY_STEP}: read-back failed: ${LOCAL_KEY_FILE} and ${name} do not hold the same key; run npm run migrate again`);
        return 1;
      }
      print(`${PASSPORT_KEY_STEP}: done: ${what}; both hold the same key`);
      return 0;
    },
  };
}

/** The state folder and the secret file of a loaded config. */
export interface KeyPlaces {
  stateDir: string;
  secretsFile: string;
}

/** The passport key step of the state folder's passport.key against the secret file's `name` line. */
export const statePassportKeyStep = (at: KeyPlaces, name: string): PassportKeyStep =>
  localKeyFile(join(at.stateDir, LOCAL_KEY_FILE), name).step(at.secretsFile);

/** Doctor's one `name` line: ok when it and passport.key hold the same key. Never prints a value. */
export async function passportKeyCheck(at: KeyPlaces, name: string): Promise<{ ok: boolean; msg: string; fix?: string }> {
  const { key, secret } = await statePassportKeyStep(at, name).read();
  return key !== null && key === secret
    ? { ok: true, msg: `${name} and ${LOCAL_KEY_FILE} hold the same key` }
    : { ok: false, msg: `${name} and ${LOCAL_KEY_FILE} do not hold the same key`, fix: "run npm run migrate" };
}

/**
 * The passport key in setup (design 08-permissions): a new key in the secret file (`setSecret`) and passport.key when
 * neither holds one; passport.key from the secret file when only it holds the key. A passport.key alone is left for
 * `npm run migrate`, and a set value is never overwritten. Prints no key.
 */
export async function ensurePassportKey(
  at: KeyPlaces, name: string, setSecret: (value: string) => Promise<void>, print: (line: string) => void,
): Promise<void> {
  const step = statePassportKeyStep(at, name);
  const { key, secret } = await step.read();
  if (key !== null) {
    if (key !== secret) print(`   ${LOCAL_KEY_FILE} is not in ${name} yet: run npm run migrate`);
    return;
  }
  const value = secret ?? newPassportKey();
  if (secret === null) await setSecret(value);
  await mkdir(at.stateDir, { recursive: true, mode: 0o700 });
  await step.writeKeyFile(value);
  print(secret === null ? `   made a new passport key in ${name} and ${LOCAL_KEY_FILE}` : `   wrote ${LOCAL_KEY_FILE} from ${name}`);
}
