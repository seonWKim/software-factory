import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOP_LEVEL_KEYS } from "../src/config-keys.js";
import { FILE_ONLY_KEYS, editConfigFile } from "../src/core/config-writer.js";
import { EXTRA_DENY_PATHS_KEY } from "../src/core/extra-deny-paths.js";
import { keyRefusal } from "../src/core/settings.js";
import { PROJECT_SETTABLE_KEYS, SETTABLE_KEYS } from "../src/shared/settings-keys.js";
import { load, rewrite, root } from "./helpers/extra-deny-paths.js";

afterEach(() => vi.unstubAllEnvs());

describe("where the key can be set", () => {
  it("is a top-level key, so a config with it loads without an unknown-key error", async () => {
    expect(TOP_LEVEL_KEYS).toContain(EXTRA_DENY_PATHS_KEY);
    const { dir, outside } = root();
    rewrite(dir, { extra_deny_paths: [join(outside, "private")] });
    await expect(load(dir)).resolves.toBeDefined();
  });

  it("is not settable from the settings command, the dashboard or chat, and the config writer refuses it", async () => {
    expect(keyRefusal(EXTRA_DENY_PATHS_KEY)).not.toBeNull();
    expect(SETTABLE_KEYS as readonly string[]).not.toContain(EXTRA_DENY_PATHS_KEY);
    expect(PROJECT_SETTABLE_KEYS as readonly string[]).not.toContain(EXTRA_DENY_PATHS_KEY);
    expect(FILE_ONLY_KEYS as readonly string[]).not.toContain(EXTRA_DENY_PATHS_KEY);
    const r = await editConfigFile({} as never, { key: EXTRA_DENY_PATHS_KEY, value: JSON.stringify(["/srv/private"]), confirm: true });
    expect(r).toMatchObject({ ok: false, refusal: expect.stringContaining(`${EXTRA_DENY_PATHS_KEY} is not a file-only key`) });
  });
});
