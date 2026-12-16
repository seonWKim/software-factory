// The solo passport key (RFC 0015 §8 "Solo vs enterprise"): one random key in the state folder, made on first use
// with mode 0600 and denied to agents (compose's deny_paths). Every process on this machine (CLI, UI, controller,
// worker) signs and verifies with it. Enterprise replicas take a shared key from the SecretStore instead.
// Phase 1 of moving the key into the secret file (design 08-permissions): the passport key step keeps the secret
// file's line and the key file in step; identity still reads the key file.

import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SecretProvider } from "../../passport/keys.js";
import { type SecretName, secretName } from "../../../shared/secret-store.js";

export const LOCAL_KEY_FILE = "passport.key";

/** The passport key step's name in `migrate --status --json`'s pending list. */
export const PASSPORT_KEY_STEP = "passport key";

/** A new random 32-byte key, as 64 hex characters. */
const newPassportKey = (): string => randomBytes(32).toString("hex");

/** Writes `value` to the secret file's line of the passport key (setup's `setSecret`). */
export type WriteSecret = (value: string) => Promise<void>;

/** The env-file store's parser (`parseEnvFile`), passed in so the step reads the value the SecretStore loads. */
export type ParseSecrets = (text: string, names: Iterable<SecretName>) => Map<SecretName, string>;

/** What the two sources hold. `secretFile`: the secret file exists. An empty value is null. */
export interface KeySources {
  secretFile: boolean;
  key: string | null;
  secret: string | null;
}

/** The two sources hold the same non-empty key. */
const inStep = (s: KeySources): boolean => s.key !== null && s.key === s.secret;

/**
 * The passport key step between the key file and the secret file's `name=` line. Nothing it prints holds a key.
 */
export interface PassportKeyStep {
  /** PASSPORT_KEY_STEP: its name in the pending list. */
  readonly name: string;
  /** True when the secret file exists and the two sources do not hold the same non-empty key. */
  pending(): Promise<boolean>;
  /**
   * `npm run migrate`: copies the missing side (a new key when neither holds one), reads the copy back and exits 0
   * only when both hold the same value. Different values: refused with exit 1, nothing changed. `status` and
   * `dry-run` write nothing. No secret file: off.
   */
  run(mode: "status" | "dry-run" | "apply", print: (line: string) => void): Promise<number>;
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

/** Writes `value` to the key file (mode 0600), never over a key; an empty key file holds none and is replaced. */
async function writeKeyFile(path: string, value: string): Promise<void> {
  if ((await readOrNull(path)) === "") await unlink(path);
  await linkKey(path, value);
}

/** A SecretProvider for `name` backed by the key file at `path`, created once (an atomic link into place, so two processes agree). */
export function localKeyFile(path: string, name: string): SecretProvider {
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
  };
}

/** The state folder and the secret file of a loaded config. */
export interface KeyPlaces {
  stateDir: string;
  secretsFile: string;
}

const keyPath = (at: KeyPlaces): string => join(at.stateDir, LOCAL_KEY_FILE);

/** What passport.key and the secret file's `name` line hold; `parse` is the env-file store's, so it is the value the store loads. */
async function readSources(at: KeyPlaces, name: string, parse: ParseSecrets): Promise<KeySources> {
  const text = await readOrNull(at.secretsFile);
  const key = (await readOrNull(keyPath(at))) || null;
  const secret = text === null ? null : (parse(text, [secretName(name)]).get(secretName(name)) ?? null);
  return { secretFile: text !== null, key, secret };
}

/** The passport key step of the state folder's passport.key against the secret file's line. */
export function statePassportKeyStep(at: KeyPlaces, name: string, writeSecret: WriteSecret, parse: ParseSecrets): PassportKeyStep {
  return {
    name: PASSPORT_KEY_STEP,
    async pending() {
      const s = await readSources(at, name, parse);
      return s.secretFile && !inStep(s);
    },
    async run(mode, print) {
      const s = await readSources(at, name, parse);
      if (!s.secretFile) {
        print(`${PASSPORT_KEY_STEP}: off (no secret file at ${at.secretsFile}; run npm run setup)`);
        return 0;
      }
      if (inStep(s)) {
        print(`${PASSPORT_KEY_STEP}: ${LOCAL_KEY_FILE} and ${name} hold the same key`);
        return 0;
      }
      if (s.key !== null && s.secret !== null) {
        // Which key is right is the owner's call: identity signs with passport.key, so changing either one by guess
        // could swap the key or lose it.
        const why = `${LOCAL_KEY_FILE} and ${name} hold different keys; nothing changed. Make them the same (identity signs with ${LOCAL_KEY_FILE}), then run npm run migrate again`;
        print(`${PASSPORT_KEY_STEP}: ${mode === "apply" ? "refused" : "pending: would refuse"}: ${why}`);
        return mode === "apply" ? 1 : 0;
      }
      const what = s.key !== null ? `copy ${LOCAL_KEY_FILE} into ${name}` : s.secret !== null ? `write ${LOCAL_KEY_FILE} from ${name}` : `make a new key in ${name} and ${LOCAL_KEY_FILE}`;
      if (mode !== "apply") {
        print(`${PASSPORT_KEY_STEP}: pending: ${mode === "dry-run" ? "would " : ""}${what}`);
        return 0;
      }
      const value = s.key ?? s.secret ?? newPassportKey();
      if (s.secret === null) await writeSecret(value);
      if (s.key === null) {
        await mkdir(at.stateDir, { recursive: true, mode: 0o700 });
        await writeKeyFile(keyPath(at), value);
      }
      const after = await readSources(at, name, parse);
      if (after.key !== value || after.secret !== value) {
        print(`${PASSPORT_KEY_STEP}: read-back failed: ${LOCAL_KEY_FILE} and ${name} do not hold the same key; run npm run migrate again`);
        return 1;
      }
      print(`${PASSPORT_KEY_STEP}: done: ${what}; both hold the same key`);
      return 0;
    },
  };
}

/**
 * Health's sentences for the passport key row (design 09-health, 2026-12-16): no variable name, command or file name.
 * Kept here, not in core's PLAIN, because an identity plugin importing core breaks the dependency-direction budget.
 */
export const PASSPORT_KEY_PLAIN = {
  unsaved: "The factory's signing key isn't saved for the agents yet. Details: how to save it.",
  noFile: "The factory's signing key file is missing, and the saved copy can restore it. Details: how to restore it.",
  none: "The factory has no signing key yet. Details: how to make one.",
  differ: "The factory's two copies of the signing key differ, so nothing was changed. Details: how to fix it.",
};

/** Doctor's one `name` line: ok when it and passport.key hold the same key. Never prints a value. */
export async function passportKeyCheck(at: KeyPlaces, name: string, parse: ParseSecrets): Promise<{ ok: boolean; msg: string; fix?: string; warn?: boolean; plain?: string }> {
  const s = await readSources(at, name, parse);
  if (inStep(s)) return { ok: true, msg: `${name} and ${LOCAL_KEY_FILE} hold the same key` };
  const msg = `${name} and ${LOCAL_KEY_FILE} do not hold the same key`;
  const fix = "run npm run migrate";
  // Only two keys that differ need the owner's choice; a missing side is filled in by npm run migrate (design 09-health).
  if (s.key !== null && s.secret !== null) return { ok: false, msg, fix, plain: PASSPORT_KEY_PLAIN.differ };
  const plain = s.key !== null ? PASSPORT_KEY_PLAIN.unsaved : s.secret !== null ? PASSPORT_KEY_PLAIN.noFile : PASSPORT_KEY_PLAIN.none;
  return { ok: false, warn: true, msg, fix, plain };
}

/**
 * The passport key in setup (design 08-permissions): a new key in the secret file (`writeSecret`) and passport.key when
 * neither holds one; passport.key from the secret file when only it holds the key. A passport.key alone is left for
 * `npm run migrate`, and a set value is never overwritten. Prints no key.
 */
export async function ensurePassportKey(at: KeyPlaces, name: string, writeSecret: WriteSecret, parse: ParseSecrets, print: (text: string) => void): Promise<void> {
  const s = await readSources(at, name, parse);
  if (s.key !== null) {
    if (!inStep(s)) print(`   ${LOCAL_KEY_FILE} is not in step with ${name} yet: run npm run migrate`);
    return;
  }
  const value = s.secret ?? newPassportKey();
  if (s.secret === null) await writeSecret(value);
  await mkdir(at.stateDir, { recursive: true, mode: 0o700 });
  await writeKeyFile(keyPath(at), value);
  print(s.secret === null ? `   made a new passport key in ${name} and ${LOCAL_KEY_FILE}` : `   wrote ${LOCAL_KEY_FILE} from ${name}`);
}
