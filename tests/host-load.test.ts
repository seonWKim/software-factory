// system.load and the host-load reader (src/shared/host-load.ts): load averages and the programs that use the most CPU, with a
// fake process reader so `ps` never runs; command names only, never arguments.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { loadWords, parsePs, readHostLoad } from "../src/shared/host-load.js";

describe("readHostLoad", () => {
  it("answers the 1, 5 and 15 minute averages and the top programs by CPU, each with its processes together, highest first", async () => {
    const read = async () => [{ name: "a", cpu_percent: 1 }, { name: "node", cpu_percent: 65 }, { name: "b", cpu_percent: 10 }, { name: "node", cpu_percent: 50 }, { name: "c", cpu_percent: 2 }, { name: "d", cpu_percent: 3 }, { name: "e", cpu_percent: 4 }];
    const r = await readHostLoad(read, () => [42, 30, 20], 10);
    expect([r.load_1m, r.load_5m, r.load_15m]).toEqual([42, 30, 20]);
    expect(r.top.map((p) => p.cpu_percent)).toEqual([115, 10, 4, 3, 2]);
    expect(r.top[0]).toEqual({ name: "node", processes: 2, cpu_percent: 115 });
    expect(r.cores).toBe(10);
  });
  it("keeps command names only, never arguments or paths", () => {
    const rows = parsePs("  65.2 /usr/local/bin/node\n  1.0 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper\nbad line\n");
    expect(rows[0]).toEqual({ name: "node", cpu_percent: 65.2 });
    expect(JSON.stringify(rows)).not.toContain("/usr");
  });
  it("names an app's helpers by the app, and a program stored under its version by its name", () => {
    const rows = parsePs("1.0 /Applications/Google Chrome.app/Contents/Frameworks/x/Google Chrome Helper (Renderer)\n2.0 /Users/a/.local/share/claude/versions/2.1.346\n");
    expect(rows.map((r) => r.name)).toEqual(["Google Chrome", "claude"]);
  });
  it("says what the load means for the cores: the same load is too much for 10 cores and light for 64", () => {
    const load = { load_1m: 21, load_5m: 20, load_15m: 19, top: [] };
    expect(loadWords({ ...load, cores: 10 }, { free_memory_percent: 64, swap_used_mb: 5632, swap_total_mb: 7168 })).toBe(
      "Load 21.0 on 10 cores: overloaded, 2.1 times what the cores can run at once, so work is slow (5 minutes 20.0, 15 minutes 19.0). Memory: 64% free, 5.5 of 7.0 GB of swap in use.");
    expect(loadWords({ ...load, cores: 64 }, null)).toContain("light, 33% of what the cores can run at once");
  });
});

describe("system.load", () => {
  it("is a registered GET read", () => {
    const c = REGISTRY.capabilities.find((x) => x.id === "system.load");
    expect(c?.method).toBe("GET");
    expect(c?.permission).toBe("read");
  });
});
