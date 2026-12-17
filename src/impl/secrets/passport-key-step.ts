// The solo passport key (RFC 0015 §8 "Solo vs enterprise"): identity signs with the SecretStore's SF_PASSPORT_KEY
// (src/identity/runtime/start.ts). Setup writes that line only. An old install may still hold passport.key in the
// state folder (denied to agents by compose's deny_paths): `npm run migrate` copies it into the secret file's line
// and deletes it. This is the only source file that reads passport.key (tests/architecture/credential-floors.test.ts).

import { randomBytes } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Check } from "../../core/health-check.js";
import { secretName } from "../../shared/secret-store.js";
import { parseEnvFile } from "./env-file-secret-store.js";

export const LOCAL_KEY_FILE = "passport.key";

/** The passport key step's name in `migrate --status --json`'s pending list. */
export const PASSPORT_KEY_STEP = "passport key";

/** The shortest key identity signs with (src/identity/runtime/start.ts). */
const MIN_KEY_LENGTH = 32;

/** A new random 32-byte key, as 64 hex characters. */
const newPassportKey = (): string => randomBytes(32).toString("hex");

/** Writes `value` to the secret file's line of the passport key (setup's `setSecret`). */
export type WriteSecret = (value: string) => Promise<void>;

/** What the two sources hold. `secretFile`: the secret file exists. An empty value is null. */
interface KeySources {
  secretFile: boolean;
  key: string | null;
  secret: string | null;
}

/** The migrate passport key step. Nothing it prints holds a key. */
export interface PassportKeyStep {
  /** PASSPORT_KEY_STEP: its name in the pending list. */
  readonly name: string;
  /** True when the secret file exists and passport.key holds a key the secret file's line does not hold yet. */
  pending(): Promise<boolean>;
  /**
   * `npm run migrate`: copies passport.key into an empty line, reads both back and deletes passport.key once both
   * hold the same key. Different keys: refused with exit 1, nothing changed. `status` and `dry-run` write nothing.
   * No secret file: off. No passport.key: nothing to do.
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

/** The state folder and the secret file of a loaded config. */
export interface KeyPlaces {
  stateDir: string;
  secretsFile: string;
}

const keyPath = (at: KeyPlaces): string => join(at.stateDir, LOCAL_KEY_FILE);

/** The secret file's `name` line as the env-file store loads it; null when the file or the value is missing. */
async function readSecret(secretsFile: string, name: string): Promise<{ secretFile: boolean; secret: string | null }> {
  const text = await readOrNull(secretsFile);
  const secret = text === null ? null : (parseEnvFile(text, [secretName(name)]).get(secretName(name)) ?? null);
  return { secretFile: text !== null, secret: secret || null };
}

/** What passport.key and the secret file's `name` line hold. */
async function readSources(at: KeyPlaces, name: string): Promise<KeySources> {
  return { ...(await readSecret(at.secretsFile, name)), key: (await readOrNull(keyPath(at))) || null };
}

/** The migrate step that moves the state folder's passport.key into the secret file's `name` line. */
export function statePassportKeyStep(at: KeyPlaces, name: string, writeSecret: WriteSecret): PassportKeyStep {
  return {
    name: PASSPORT_KEY_STEP,
    async pending() {
      const s = await readSources(at, name);
      return s.secretFile && s.key !== null && s.key !== s.secret;
    },
    async run(mode, print) {
      const s = await readSources(at, name);
      if (!s.secretFile) {
        print(`${PASSPORT_KEY_STEP}: off (no secret file at ${at.secretsFile}; run npm run setup)`);
        return 0;
      }
      const key = s.key;
      if (key === null) {
        print(`${PASSPORT_KEY_STEP}: nothing to do (no ${LOCAL_KEY_FILE})`);
        return 0;
      }
      if (s.secret !== null && s.secret !== key) {
        // Which key is right is the owner's call: changing either one by guess could swap the key or lose it.
        const why = `${LOCAL_KEY_FILE} and ${name} hold different keys; nothing changed. Identity signs with ${name}: keep the right key there, delete ${LOCAL_KEY_FILE}, then run npm run migrate again`;
        print(`${PASSPORT_KEY_STEP}: ${mode === "apply" ? "refused" : "pending: would refuse"}: ${why}`);
        return mode === "apply" ? 1 : 0;
      }
      const what = s.secret === null ? `copy ${LOCAL_KEY_FILE} into ${name}, then delete ${LOCAL_KEY_FILE}` : `delete ${LOCAL_KEY_FILE}, which ${name} already holds`;
      if (mode !== "apply") {
        print(`${PASSPORT_KEY_STEP}: pending: ${mode === "dry-run" ? "would " : ""}${what}`);
        return 0;
      }
      if (s.secret === null) await writeSecret(key);
      const after = await readSources(at, name);
      if (after.key !== key || after.secret !== key) {
        print(`${PASSPORT_KEY_STEP}: read-back failed: ${LOCAL_KEY_FILE} and ${name} do not hold the same key; ${LOCAL_KEY_FILE} kept; run npm run migrate again`);
        return 1;
      }
      await unlink(keyPath(at));
      print(`${PASSPORT_KEY_STEP}: done: ${what}`);
      return 0;
    },
  };
}

/**
 * Health's sentences for the passport key row (design 09-health): no variable name, command or file name.
 */
export const PASSPORT_KEY_PLAIN = {
  unsaved: "The factory's signing key isn't saved yet. Details: how to save it.",
  none: "The factory has no signing key yet. Details: how to make one.",
  short: "The factory's signing key is too short to be safe. Details: how to make a new one.",
  differ: "The factory has two different signing keys. Details: how to keep one.",
};

/** Doctor's and Health's next step for each passport key state, in plain words (design 09-health). */
export const PASSPORT_KEY_FIX = {
  unsaved: "Run npm run migrate, then restart the factory.",
  none: "Run npm run setup, then restart the factory.",
  differ: "Make the two copies the same, then run npm run migrate.",
};

/**
 * Doctor's one `name` line, at the level startup acts on (design 09-health): FAIL when the line is missing (`unsaved`
 * when passport.key holds a key, `none` when neither does) or shorter than 32 characters, since startup refuses then;
 * a warn when passport.key holds a different key (`differ`: identity starts with the line's key); ok otherwise,
 * passport.key gone or the same. Never prints a value.
 */
export async function passportKeyCheck(at: KeyPlaces, name: string): Promise<Check> {
  const { secret, key } = await readSources(at, name);
  if (secret === null) {
    const state = key === null ? "none" : "unsaved";
    const msg = key === null ? `${name} is not set` : `${name} is not set; ${LOCAL_KEY_FILE} holds the key`;
    return { ok: false, msg, fix: PASSPORT_KEY_FIX[state], plain: PASSPORT_KEY_PLAIN[state] };
  }
  if (secret.length < MIN_KEY_LENGTH) {
    return { ok: false, msg: `${name} is shorter than ${MIN_KEY_LENGTH} characters`, fix: `empty ${name} in the secret file, then run npm run setup to make a new key`, plain: PASSPORT_KEY_PLAIN.short };
  }
  if (key !== null && key !== secret) {
    return { ok: false, warn: true, msg: `${name} and ${LOCAL_KEY_FILE} do not hold the same key`, fix: PASSPORT_KEY_FIX.differ, plain: PASSPORT_KEY_PLAIN.differ };
  }
  return { ok: true, msg: `${name} is set (${MIN_KEY_LENGTH} characters or more)` };
}

/**
 * The passport key in setup: writes the secret file's `name` line only, never passport.key. A set value is left
 * alone; an empty one takes passport.key's key when that file holds one, else one new random key. Prints no key.
 */
export async function ensurePassportKey(at: KeyPlaces, name: string, writeSecret: WriteSecret, print: (text: string) => void): Promise<void> {
  const s = await readSources(at, name);
  if (s.secret !== null) {
    if (s.key !== null && s.key !== s.secret) print(`   ${LOCAL_KEY_FILE} holds a different key than ${name}: run npm run migrate`);
    return;
  }
  await writeSecret(s.key ?? newPassportKey());
  print(s.key !== null ? `   copied ${LOCAL_KEY_FILE} into ${name}` : `   made a new passport key in ${name}`);
}
