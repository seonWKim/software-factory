// The dashboard's Add model credential dialog writes the secret file and the pause ends after the reload.

import { readFileSync, rmSync, statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { modelCredentialDialog } from "../src/compose.js";
import { RELOAD_MS } from "../src/impl/secrets/env-file-secret-store.js";
import { REGISTRY } from "../src/plugins.js";
import type { UserId } from "../src/shared/types.js";
import { MODEL_CREDENTIAL_PATH } from "../src/ui/model-credential.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { type ApiDeps, respond } from "../src/ui/server.js";
import { SELECTION, TOKEN, cleanupModelCredentialDirs, factory } from "./helpers/model-credential-factory.js";

afterEach(cleanupModelCredentialDirs);

describe("a missing model credential (design §5 Restarts, setup state)", () => {
  // Bug: the dashboard says a credential is missing but cannot add one; the owner must open a terminal for `npm run setup`.
  // Bug: the save ends the pause at once, but the workers' secret store reads the file again only after RELOAD_MS, so a
  // tick in that window finds no credential, starts the pause again, logs the warning again, and the row comes back.
  it("the dashboard's Add model credential writes the secret file (made when absent); a tick before the reload keeps the pause quietly, the first after it clears Needs you and claims the run", async () => {
    const f = await factory();
    await f.tick();
    const [queued] = await f.store.listRuns(f.item.id);
    const owner = "local:owner@example.com" as UserId;
    await f.store.claimOwner(owner);
    rmSync(f.file); // no secret file: the dialog makes it, as `npm run setup` would
    const dialog = modelCredentialDialog({ registry: REGISTRY, plugins: SELECTION, secretsFile: f.file })!;
    expect(dialog.secrets).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]);
    const csrfToken = newCsrfToken();
    const settings = { base: {} as never, repo: { owner: "o", name: "r" }, actor: owner, resolveProject: async () => null, csrfToken, modelCredential: dialog };
    const pauses = { principal: async () => owner, authorize: async () => ({ allow: true as const }), csrfToken, log: f.log };
    const d: ApiDeps = { ...f.d, settings, pauses };
    const r = await respond(d, {
      method: "POST", url: MODEL_CREDENTIAL_PATH, host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken,
      body: JSON.stringify({ values: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } }),
    });
    expect(JSON.parse(r.body)).toEqual({ saved: ["CLAUDE_CODE_OAUTH_TOKEN"] });
    expect(r.body).not.toContain(TOKEN);
    expect(readFileSync(f.file, "utf8")).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`);
    expect(statSync(f.file).mode & 0o777).toBe(0o600);
    const warnings = () => f.log.lines.filter((l) => l.msg.startsWith("model credential missing")).length;
    const before = warnings();
    const pause = await f.store.getClaimPause("model_credential");
    // Inside the reload window the workers still read the old file: the pause that holds stays as it was, no new warning.
    f.clock.advance(1000);
    await f.tick();
    expect(await f.store.getClaimPause("model_credential")).toEqual(pause);
    expect(warnings()).toBe(before);
    expect((await f.store.getRun(queued!.id))!.status).toBe("queued");
    // The workers' secret store reads the file again within RELOAD_MS: the next tick ends the pause, no restart.
    f.clock.advance(RELOAD_MS);
    await f.tick();
    expect(await f.store.getClaimPause("model_credential")).toBeNull();
    expect((await f.overview()).system_actions).toEqual([]);
    expect((await f.store.getRun(queued!.id))!.status).toBe("succeeded");
    expect(warnings()).toBe(before);
    expect(f.log.lines.map((l) => JSON.stringify(l))).not.toContainEqual(expect.stringContaining(TOKEN));
  });
});
