// The store setup steps read and write, opened through the CLI wiring (the dashboard's setup.step passes the same).

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CliWiring, FactoryStore, Loaded } from "../../command.js";

/** The store, opened and migrated; null (with the reason printed) when it is not ready yet. */
export async function openStore(loaded: Loaded, print: (line: string) => void, wiring: Pick<CliWiring, "buildStatsStore">): Promise<FactoryStore | null> {
  await mkdir(join(loaded.stateDir, "db"), { recursive: true, mode: 0o700 });
  let store: FactoryStore | null = null;
  try {
    store = await wiring.buildStatsStore(loaded);
    await store.migrate();
    return store;
  } catch (err) {
    await store?.close();
    print(`   the store is not ready: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    return null;
  }
}
