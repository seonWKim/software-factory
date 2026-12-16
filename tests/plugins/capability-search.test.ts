// Plugin registry: CapabilitySearch wiring.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/load-config.js";
import { build } from "../../src/compose.js";
import type { WorkerDeps } from "../../src/worker/index.js";
import { Bm25CapabilitySearch } from "../../src/impl/capability/bm25-capability-search.js";
import { ListAllCapabilitySearch } from "../../src/impl/capability/list-all-capability-search.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { fakeRepoLookup } from ".././helpers/fakes/config.js";
import { REAL, root as rootWith } from "./support.js";

/** `root` with the passport key startup needs in the secret file. */
const root = (config: Record<string, unknown>): string => rootWith(config, "GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n");

describe("plugin registry: CapabilitySearch wiring", () => {
  const capabilityOf = async (capability?: string) => {
    const plugins = capability ? { ...(REAL.plugins as object), capability } : REAL.plugins;
    const dir = root({ ...REAL, store: { type: "sqlite" }, plugins: { ...(plugins as object), awake: "none" } });
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "guide.md"), "# Guide\n\nHow the zebra works.\n");
    const built = await build(await loadConfig(dir), { clock: new FakeClock(), repoLookup: fakeRepoLookup });
    try {
      return (built.worker as unknown as { d: WorkerDeps }).d.capability;
    } finally {
      await built.close();
    }
  };

  it("the checked-in config selects bm25, and build() passes it to the worker", async () => {
    expect((REAL.plugins as Record<string, unknown>).capability).toBe("bm25");
    const c = await capabilityOf();
    expect(c).toBeInstanceOf(Bm25CapabilitySearch);
    expect((await c!.search("zebra", 8)).map((x) => x.id)).toEqual(["docs/guide.md"]);
  });

  it('"capability": "bm25" gives Bm25CapabilitySearch over the code root\'s docs; switching back gives list-all', async () => {
    const c = await capabilityOf("bm25");
    expect(c).toBeInstanceOf(Bm25CapabilitySearch);
    expect((await c!.search("zebra", 8)).map((x) => x.id)).toEqual(["docs/guide.md"]);
    expect(await capabilityOf("list-all")).toBeInstanceOf(ListAllCapabilitySearch);
  });
});
