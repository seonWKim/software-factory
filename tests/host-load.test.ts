// system.load and the host-load reader (src/shared/host-load.ts): load averages and the top processes by CPU, with a
// fake process reader so `ps` never runs; command names only, never arguments.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { parsePs, readHostLoad } from "../src/shared/host-load.js";

describe("readHostLoad", () => {
  it("answers the 1, 5 and 15 minute averages and the top processes by CPU, highest first", async () => {
    const read = async () => [{ name: "a", cpu_percent: 1 }, { name: "node", cpu_percent: 65 }, { name: "b", cpu_percent: 10 }, { name: "node", cpu_percent: 50 }, { name: "c", cpu_percent: 2 }, { name: "d", cpu_percent: 3 }, { name: "e", cpu_percent: 4 }];
    const r = await readHostLoad(read, () => [42, 30, 20]);
    expect([r.load_1m, r.load_5m, r.load_15m]).toEqual([42, 30, 20]);
    expect(r.top.map((p) => p.cpu_percent)).toEqual([65, 50, 10, 4, 3]);
    expect(r.top[0]).toEqual({ name: "node", cpu_percent: 65 });
  });
  it("keeps command names only, never arguments or paths", () => {
    const rows = parsePs("  65.2 /usr/local/bin/node\n  1.0 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper\nbad line\n");
    expect(rows[0]).toEqual({ name: "node", cpu_percent: 65.2 });
    expect(JSON.stringify(rows)).not.toContain("/usr");
  });
});

describe("system.load", () => {
  it("is a registered GET read", () => {
    const c = REGISTRY.capabilities.find((x) => x.id === "system.load");
    expect(c?.method).toBe("GET");
    expect(c?.permission).toBe("read");
  });
});
