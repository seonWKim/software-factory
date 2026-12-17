// The passport key at startup and in doctor agree (design 09-health, passport key row): `factory dev` and `factory ui`
// both start Identity through compose's startProcessIdentity, which refuses, in plain words naming what to run, when
// the secret file has no SF_PASSPORT_KEY; doctor calls those states FAIL and the states that start a warn or ok.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startProcessIdentity } from "../src/compose.js";
import { PASSPORT_KEY } from "../src/identity/index.js";
import { KEY_NOT_SAVED } from "../src/identity/passport/keys.js";
import { PASSPORT_KEY_FIX, passportKeyCheck } from "../src/impl/secrets/passport-key-step.js";
import { loadConfig } from "../src/load-config.js";
import { Plugins } from "../src/plugin-set.js";
import { checkStatus } from "../src/core/health-check.js";
import { reportRows } from "../src/ui/health.js";
import { newStore } from "./helpers/store.js";
import { REAL, root } from "./helpers/secret-names-fixture.js";

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A loaded config whose secret file holds `secrets` and whose passport.key holds `key` (absent: no file). */
async function place(secrets: string, key?: string) {
  const loaded = await loadConfig(root(REAL, secrets), { platform: "linux" });
  mkdirSync(loaded.stateDir, { recursive: true });
  if (key !== undefined) writeFileSync(join(loaded.stateDir, "passport.key"), `${key}\n`, { mode: 0o600 });
  return loaded;
}

/** Starts this process's Identity the way dev and ui do: "started", or the refusal's message. */
async function startup(loaded: Awaited<ReturnType<typeof place>>): Promise<string> {
  const { store, clock } = await newStore();
  const secrets = await new Plugins(loaded).secrets();
  try {
    const runtime = await startProcessIdentity(store, clock, secrets);
    await runtime.stop();
    return "started";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

describe("the passport key at startup", () => {
  it("unsaved (passport.key, no SF_PASSPORT_KEY): refuses in plain words naming npm run migrate", async () => {
    const out = await startup(await place("SF_PASSPORT_KEY=\n", KEY_A));
    expect(out).toBe(KEY_NOT_SAVED);
    expect(out).toContain("npm run migrate");
    expect(out).not.toMatch(/SF_[A-Z_]+|passport\.key/);
  });

  it("none (no key in either place): refuses naming npm run migrate and npm run setup", async () => {
    const out = await startup(await place("OTHER=x\n"));
    expect(out).toBe(KEY_NOT_SAVED);
    expect(out).toContain("npm run migrate");
    expect(out).toContain("npm run setup");
  });

  it("SF_PASSPORT_KEY set, passport.key missing or different: starts", async () => {
    expect(await startup(await place(`SF_PASSPORT_KEY=${KEY_B}\n`))).toBe("started");
    expect(await startup(await place(`SF_PASSPORT_KEY=${KEY_B}\n`, KEY_A))).toBe("started");
  });
});

describe("doctor's passport key check matches startup", () => {
  const states = [
    { state: "unsaved", secrets: "SF_PASSPORT_KEY=\n", key: KEY_A, status: "fail", fix: PASSPORT_KEY_FIX.unsaved },
    { state: "none", secrets: "OTHER=x\n", key: undefined, status: "fail", fix: PASSPORT_KEY_FIX.none },
    { state: "differ", secrets: `SF_PASSPORT_KEY=${KEY_B}\n`, key: KEY_A, status: "warn", fix: PASSPORT_KEY_FIX.differ },
    // Owner's /retry answer on #1146: noFile is the normal state after migrate, so it stays ok with no fix.
    { state: "noFile", secrets: `SF_PASSPORT_KEY=${KEY_B}\n`, key: undefined, status: "ok", fix: undefined },
  ] as const;

  for (const s of states) {
    it(`${s.state}: ${s.status}, and startup ${s.status === "fail" ? "refuses" : "starts"}`, async () => {
      const loaded = await place(s.secrets, s.key);
      const check = await passportKeyCheck(loaded, PASSPORT_KEY);
      expect(checkStatus(check)).toBe(s.status);
      expect(check.fix).toBe(s.fix);
      expect(await startup(loaded)).toBe(s.status === "fail" ? KEY_NOT_SAVED : "started");
      for (const line of [check.msg, check.fix ?? "", check.plain ?? ""]) for (const k of [KEY_A, KEY_B]) expect(line).not.toContain(k);
    });
  }

  it("each Health row that is not ok gives its next step in Details as a plain sentence with no variable name", async () => {
    for (const s of states.filter((x) => x.fix !== undefined)) {
      const check = await passportKeyCheck(await place(s.secrets, s.key), PASSPORT_KEY);
      const [row] = reportRows([check]);
      expect(row!.status).toBe(s.status);
      const next = row!.detail!.split("\n").at(-1)!;
      expect(next).toBe(s.fix);
      expect(next).toMatch(/^[A-Z].*\.$/);
      expect(next).not.toMatch(/SF_[A-Z_]+|passport\.key/);
    }
  });
});
