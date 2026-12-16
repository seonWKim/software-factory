// Plugin registry: KeepAwake startup check.
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { build } from "../../src/compose.js";
import type { WorkerDeps } from "../../src/worker/index.js";
import { CaffeinateKeepAwake } from "../../src/impl/awake/caffeinate-keep-awake.js";
import { NoKeepAwake } from "../../src/impl/awake/no-keep-awake.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { fakeRepoLookup } from ".././helpers/fakes/config.js";
import { REAL, pathWithFakeCaffeinate, root as rootWith } from "./support.js";
import { tempDir } from "../helpers/temp-dir.js";

const root = (config: Record<string, unknown>): string => rootWith(config, "GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n");

describe("plugin registry: KeepAwake startup check", () => {
  const caffeinateConfig = () =>
    root({ ...REAL, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), awake: "caffeinate" } });

  it("build() rejects caffeinate when no caffeinate executable is on PATH, naming the key and the none alternative", async () => {
    const loaded = await loadConfig(caffeinateConfig());
    vi.stubEnv("PATH", tempDir("sf-empty-bin-"));
    const err = await build(loaded, { clock: new FakeClock(), repoLookup: fakeRepoLookup }).then(
      async (b) => {
        await b.close();
        return null;
      },
      (e: Error) => e.message,
    );
    expect(err).toContain("plugins.awake");
    expect(err).toContain("caffeinate");
    expect(err).toMatch(/"none"/);
  });

  it("build() wires caffeinate when the executable is on PATH", async () => {
    const loaded = await loadConfig(caffeinateConfig());
    vi.stubEnv("PATH", pathWithFakeCaffeinate());
    const built = await build(loaded, { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect((built.worker as unknown as { d: WorkerDeps }).d.awake).toBeInstanceOf(CaffeinateKeepAwake);
    } finally {
      await built.close();
    }
  });

  it("build() wires none without looking for caffeinate", async () => {
    const loaded = await loadConfig(root({ ...REAL, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), awake: "none" } }));
    vi.stubEnv("PATH", tempDir("sf-empty-bin-"));
    const built = await build(loaded, { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      expect((built.worker as unknown as { d: WorkerDeps }).d.awake).toBeInstanceOf(NoKeepAwake);
    } finally {
      await built.close();
    }
  });
});
