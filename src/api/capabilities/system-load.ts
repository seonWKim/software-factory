// system.load: this computer's load for the system page. The handler runs here, with its host-load and withhold modules
// loaded through a dynamic import (design 09-dashboard-system).
import { type Declared, declare } from "../registry.js";
import { array, integer, number, object, string } from "../schema.js";

const LOAD = object({
  says: string(), load_1m: number(), load_5m: number(), load_15m: number(), cores: integer(), top: array(object({ name: string(), kind: string(), processes: integer(), cpu_percent: number(), folders: array(string()), items: array(string()) })),
});

export const SYSTEM_LOAD: readonly Declared[] = [
  declare({
    id: "system.load", area: "system", permission: "read", method: "GET", path: "/api/v1/system/load",
    description: "This computer's load: says (what the load means for its cores, and its memory, in words), the 1, 5 and 15 minute load averages, its cores and the programs that use the most CPU "
      + "(name, kind: test run, run, factory or other; how many processes, CPU percent together, where 100 is one core; the checkout folders and the items running there; never arguments or environment).",
    input: object({}), output: LOAD,
    run: async (c) => {
      const [{ MEMORY_SAMPLE_MS, itemLookup, loadWords, readHostLoad, runningItems }, { Withholder }] = await Promise.all([import("../../shared/host-load.js"), import("../../ui/withhold.js")]);
      const w = new Withholder(c.d.scanner);
      const running = await Promise.all((await runningItems(c.d.store)).map(async (it) => ({ ...it, title: it.title === null ? null : (await w.plain(it.title)).text })));
      const [load, [sample]] = await Promise.all([readHostLoad(undefined, undefined, undefined, itemLookup(running)), c.d.store.listHostSamples(MEMORY_SAMPLE_MS)]);
      return { says: loadWords(load, sample ?? null), ...load };
    },
  }),
];
