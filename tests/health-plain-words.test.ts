// The model credential and sandbox checks of GET /api/health in plain words.

import { afterEach, describe, expect, it, vi } from "vitest";
import { checkLine, SECRET_WORDS, secretChecks } from "../src/setup.js";
import { credentialPlain, sandboxChecks as linesToChecks } from "../src/core/health-check.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASSPORT_KEY_PLAIN, passportKeyCheck } from "../src/impl/secrets/passport-key-step.js";
import { tempDir } from "./helpers/temp-dir.js";
import { MODEL_CREDENTIAL } from "../src/impl/claude/claude-shared.js";
import { SANDBOX_LINES, type SandboxEnforcement } from "../src/impl/runner/os-sandbox.js";
import { MemorySecretStore } from "./helpers/fakes/secrets.js";
import { reportRows } from "../src/ui/health.js";

afterEach(() => {  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The model credential and sandbox checks in plain words (design 09-health, 2026-11-23): a sentence with no variable name,
// command or URL, the raw doctor line behind Details; the sandbox lines of one cause are one row; doctor's lines are unchanged.
const OFF_WHY = "Claude Code's sandbox is off on this host: sandbox is enabled but dependencies are missing: bubblewrap (bwrap) not installed, socat not installed · install missing tools (e.g. apt install bubblewrap socat) or see https://code.claude.com/docs/en/sandboxing";
const box = (enforced: boolean, why: string): SandboxEnforcement => ({ reads: { enforced, why }, writes: { enforced, why }, network: { enforced, why } });
/** doctorChecks' sandbox lines for a probe result. */
const sandboxChecks = (b: SandboxEnforcement) => linesToChecks(SANDBOX_LINES.map((line) => ({ line, ...b[line] })));
const RAW = [/[A-Z]+_[A-Z_]+/, /npm run|apt install/, /https?:\/\//];

describe("health: the model credential and sandbox checks in plain words", () => {
  it("doctor prints the same credential and sandbox lines as before", async () => {
    const missing = await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore(), SECRET_WORDS);
    expect(missing.map(checkLine)).toEqual(["FAIL  model credential missing: one of CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY (run: npm run setup)"]);
    // The check tests/ui-health-checks.test.tsx builds by hand (that jsdom test cannot load src/setup.ts).
    expect(missing).toEqual([{ ok: false, msg: missing[0]!.msg, ...credentialPlain(false) }]);
    const present = await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore({ ANTHROPIC_API_KEY: "k" }), SECRET_WORDS);
    expect(present.map(checkLine)).toEqual(["ok    model credential present (ANTHROPIC_API_KEY)"]);
    expect(sandboxChecks(box(false, OFF_WHY)).map(checkLine)).toEqual(["reads", "writes", "network"].map((k) => `warn  sandbox ${k}: not OS-enforced, so auto mode is refused (${OFF_WHY})`));
    expect(sandboxChecks(box(true, "probe ok")).map(checkLine)).toEqual(["reads", "writes", "network"].map((k) => `ok    sandbox ${k}: OS-enforced (probe ok)`));
  });

  it("each check has a plain sentence with no variable name, command or URL", async () => {
    const checks = [
      ...(await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore(), SECRET_WORDS)),
      ...(await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore({ ANTHROPIC_API_KEY: "k" }), SECRET_WORDS)),
      ...sandboxChecks(box(false, OFF_WHY)),
      ...sandboxChecks(box(true, "probe ok")),
    ];
    for (const c of checks) {
      expect(c.plain).toBeTruthy();
      for (const re of RAW) expect(c.plain).not.toMatch(re);
    }
  });

  it("reportRows: the three sandbox warnings of one cause are one row; the credential row offers the dialog, raw text behind Details", async () => {
    const credential = await secretChecks(MODEL_CREDENTIAL, new MemorySecretStore(), SECRET_WORDS);
    const sandbox = sandboxChecks(box(false, OFF_WHY));
    const rows = reportRows([{ ok: true, msg: "first" }, ...credential, ...sandbox, { ok: true, msg: "last" }]);
    expect(rows).toEqual([
      { status: "ok", msg: "first" },
      { status: "fail", msg: expect.any(String), detail: credential[0]!.msg, action: "add_model_credential" },
      { status: "warn", msg: "Auto mode is off: this computer has no OS sandbox. Details: how to install it", detail: sandbox.map((c) => c.msg).join("\n") },
      { status: "ok", msg: "last" },
    ]);
    for (const r of rows) for (const re of RAW) expect(r.msg).not.toMatch(re);
  });

  it("reportRows: sandbox lines of different causes stay apart, one row per cause", () => {
    const mixed: SandboxEnforcement = { reads: { enforced: true, why: "a" }, writes: { enforced: false, why: "b" }, network: { enforced: false, why: "b" } };
    const rows = reportRows(sandboxChecks(mixed));
    expect(rows.map((r) => r.status)).toEqual(["ok", "warn"]);
    expect(rows[1]!.detail!.split("\n")).toEqual(["sandbox writes: not OS-enforced, so auto mode is refused (b)", "sandbox network: not OS-enforced, so auto mode is refused (b)"]);
  });
});

describe("health: the passport key row", () => {
  it("shows a plain sentence, with the raw text and the fix behind Details", async () => {
    const dir = tempDir("sf-health-passport-");
    for (const [line, plain] of [["", PASSPORT_KEY_PLAIN.none], ["SF_PASSPORT_KEY=short", PASSPORT_KEY_PLAIN.short]] as const) {
      writeFileSync(join(dir, "secrets.env"), `${line}\n`);
      const check = await passportKeyCheck({ stateDir: dir, secretsFile: join(dir, "secrets.env") }, "SF_PASSPORT_KEY");
      expect(check).toMatchObject({ ok: false, plain });
      const { msg, fix } = check;
      const [row] = reportRows([check]);
      expect(row!.status).toBe("fail");
      expect(row!.msg).toBe(plain);
      for (const raw of [/SF_[A-Z_]+/, /passport\.key/, /npm run/]) expect(row!.msg).not.toMatch(raw);
      expect(row!.detail).toBe(`${msg}\n${fix}`);
    }
  });
  it("no passport key sentence names a variable, file or command", () => {
    for (const plain of Object.values(PASSPORT_KEY_PLAIN)) for (const raw of [/SF_[A-Z_]+/, /passport\.key/, /npm run/]) expect(plain).not.toMatch(raw);
  });
});
