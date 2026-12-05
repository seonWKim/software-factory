import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { buildUiParts } from "../../src/compose.js";
import { uiUserId } from "../../src/config-values.js";
import type { CliIdentity } from "../../src/shared/cli-identity.js";
import type { UserId } from "../../src/shared/types.js";
import { REAL, SQLITE, loadError, root } from "../helpers/config-keys-fixture.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const ME: CliIdentity = { user: "local:me@example.com" as UserId, from: "git user.email" };

describe("config keys: ui.user_id (issue #227)", () => {
  it("is optional: the checked-in config does not set it, and without it the page's commands have no actor", async () => {
    expect(REAL.ui === undefined || !Object.hasOwn(REAL.ui as object, "user_id")).toBe(true);
    expect(uiUserId(undefined)).toBeNull();
    expect(uiUserId({ port: 4310 })).toBeNull();
  });

  it("absent, the loopback page's commands act as the CLI identity from the environment", async () => {
    const parts = await buildUiParts(await loadConfig(root(SQLITE)), { identity: ME });
    try {
      expect(parts.commands).toMatchObject({ actor: ME.user, source: "environment" });
    } finally {
      await parts.close();
    }
  });

  it("a non-empty string loads and is the commands actor", async () => {
    const loaded = await loadConfig(root({ ...SQLITE, ui: { user_id: "github:7" } }));
    expect(uiUserId(loaded.file.ui)).toBe("github:7");
  });

  it("an empty or non-string value stops startup with an error naming the key", async () => {
    for (const user_id of ["", "   ", 7, true, null, [], {}]) {
      const err = await loadError({ ...SQLITE, ui: { user_id } });
      expect(err.message, JSON.stringify(user_id)).toContain("ui.user_id");
    }
  });

  it("each UI process makes its own random token, shared by both write routes and not in the store or on disk", async () => {
    const dir = root({ ...SQLITE, ui: { user_id: "github:7" } });
    const loaded = await loadConfig(dir);
    const first = await buildUiParts(loaded, { identity: ME });
    let second: Awaited<ReturnType<typeof buildUiParts>> | undefined;
    try {
      // ui.user_id overrides the environment's identity.
      expect(first.commands).toMatchObject({ actor: "github:7", source: "config" });
      expect(first.commands.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(first.commands.token).toBe(first.settings.csrfToken);
      second = await buildUiParts(loaded, { identity: ME });
      expect(second.commands.token).not.toBe(first.commands.token);
      const tables = await first.store.listTables();
      for (const t of tables) {
        const page = await first.store.listTableRows({ table: t.name, limit: 200 });
        expect(JSON.stringify(page), t.name).not.toContain(first.commands.token);
      }
    } finally {
      await first.close();
      await second?.close();
    }
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    for (const f of walk(dir)) {
      expect(readFileSync(f).includes(first.commands.token), f).toBe(false);
      expect(readFileSync(f).includes(second!.commands.token), f).toBe(false);
    }
  });
});
