// system.load and the host-load reader (src/shared/host-load.ts): load averages and the programs that use the most CPU, with a
// fake process reader so `ps` never runs; command names only, never arguments.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { checkoutRoot, classifyProcesses, itemLookup, loadWords, readHostLoad, runningItems } from "../src/shared/host-load.js";

const row = (name: string, cpu_percent: number, kind: "test run" | "run" | "factory" | "other" = "other", folder: string | null = null, branch: string | null = null) => ({ name, cpu_percent, kind, folder, branch });

describe("readHostLoad", () => {
  it("answers the 1, 5 and 15 minute averages and the top programs by CPU, each with its processes together, highest first", async () => {
    const read = async () => [row("a", 1), row("node", 65), row("b", 10), row("node", 50), row("c", 2), row("d", 3), row("e", 4)];
    const r = await readHostLoad(read, () => [42, 30, 20], 10);
    expect([r.load_1m, r.load_5m, r.load_15m]).toEqual([42, 30, 20]);
    expect(r.top.map((p) => p.cpu_percent)).toEqual([115, 10, 4, 3, 2]);
    expect(r.top[0]).toEqual({ name: "node", kind: "other", processes: 2, cpu_percent: 115, folders: [], items: [], places: [] });
    expect(r.cores).toBe(10);
  });
  it("names both folders of two test runs, labels them, and names the item of a folder a run holds", async () => {
    const read = async () => [row("node", 100, "test run", "slot-0", "factory/wi_0e12"), row("node", 100, "test run", "ci-green", "ci-green"), row("node", 100, "test run", "slot-0", "factory/wi_0e12"), row("node", 20, "other")];
    const r = await readHostLoad(read, () => [14.7, 10, 8], 10, itemLookup([{ id: "wi_0e12", title: "Fix the load answer", head_branch: null }]));
    expect(r.top[0]).toEqual({ name: "node", kind: "test run", processes: 3, cpu_percent: 300, folders: ["ci-green", "slot-0"], items: ["Fix the load answer"], places: ["for Fix the load answer", "in ci-green"] });
    expect(r.top[1]!.kind).toBe("other");
    const words = loadWords(r, null);
    expect(words).toContain("3 node (test runs for Fix the load answer, in ci-green) 300%");
    const plain = await readHostLoad(read, () => [14.7, 10, 8], 10);
    expect(loadWords(plain, null)).toContain("3 node (test runs in ci-green, slot-0) 300%");
  });
  it("names the item only for its own checkout: one run on an item's branch, one in a detached checkout", async () => {
    const read = async () => [row("node", 100, "test run", "slot-1", "factory/wi_0e12"), row("node", 100, "test run", "slot-0", null)];
    const r = await readHostLoad(read, () => [1, 1, 1], 10, itemLookup([{ id: "wi_0e12", title: "Fix the load answer", head_branch: null }]));
    expect(r.top[0]!.places).toEqual(["for Fix the load answer", "in slot-0"]);
    expect(loadWords(r, null)).toContain("2 node (test runs for Fix the load answer, in slot-0) 200%");
  });
});

describe("itemLookup", () => {
  it("names the item of a factory branch or an adopted head branch, by title, else by id", () => {
    const find = itemLookup([{ id: "wi_aa", title: "Load answer", head_branch: null }, { id: "wi_bb", title: null, head_branch: "fix/x" }]);
    expect([find("factory/wi_aa"), find("fix/x"), find("factory/wi_cc"), find("main")]).toEqual(["Load answer", "wi_bb", undefined, undefined]);
  });
  it("reads the items of the running runs from the store, each once", async () => {
    const store = {
      listRunsByStatus: async () => [{ work_item_id: "wi_aa" }, { work_item_id: "wi_aa" }, { work_item_id: "wi_gone" }],
      getWorkItem: async (id: string) => (id === "wi_aa" ? { id, title: "Load answer", head_branch: null } : null),
    };
    expect(await runningItems(store as never)).toEqual([{ id: "wi_aa", title: "Load answer", head_branch: null }]);
  });
});

describe("classifyProcesses", () => {
  const lsof = "p10\nn/Users/a/.worktrees/software-factory/runs/.pool/slot-0/src\np11\nn/Users/a/.worktrees/software-factory/ci-green\np12\nn/Users/a/.worktrees/software-factory/runs/.pool/slot-0\np13\nn/tmp/x\np14\nn/tmp/y\n";
  const comm = " 10 90.0 /usr/local/bin/node\n 11 80.0 /usr/local/bin/node\n 12 5.0 /usr/local/bin/node\n 13 2.0 /usr/bin/python3\n 14 1.0 /usr/local/bin/node\nbad line\n";
  const args = " 10 node /x/node_modules/.bin/vitest run --token=SECRET-TOKEN-123\n 11 node /x/vitest/vitest.mjs\n 12 node build.js\n 13 python3 s.py\n 14 node app.js\n";
  it("labels test runs, runs, the factory and other programs, with their checkout folders", () => {
    const rows = classifyProcesses(comm, args, lsof, 14);
    expect(rows.map((r) => [r.kind, r.folder])).toEqual([["test run", "slot-0"], ["test run", "ci-green"], ["run", "slot-0"], ["other", "x"], ["factory", "y"]]);
  });
  it("gives each process the branch of its checkout, from the branches read per checkout root", () => {
    const branches = new Map([["/Users/a/.worktrees/software-factory/runs/.pool/slot-0", "factory/wi_aa"]]);
    const rows = classifyProcesses(comm, args, lsof, 14, branches);
    expect(rows.map((r) => r.branch)).toEqual(["factory/wi_aa", null, "factory/wi_aa", null, null]);
    expect([checkoutRoot("/Users/a/.worktrees/p/runs/.pool/slot-0/src"), checkoutRoot("/Users/a/.worktrees/p/ci-green"), checkoutRoot("/tmp/x")])
      .toEqual(["/Users/a/.worktrees/p/runs/.pool/slot-0", "/Users/a/.worktrees/p/ci-green", null]);
  });
  it("never returns arguments or environment: a planted token in an argument is in no row nor sentence", async () => {
    const rows = classifyProcesses(comm, args, lsof, 14);
    expect(JSON.stringify(rows)).not.toContain("SECRET-TOKEN-123");
    const r = await readHostLoad(async () => rows, () => [1, 1, 1], 10);
    expect(JSON.stringify(r) + loadWords(r, null)).not.toMatch(/SECRET|--token|\/usr\/local/);
  });
});

describe("process names", () => {
  it("names an app's helpers by the app, and a program stored under its version by its name", () => {
    const rows = classifyProcesses("1 1.0 /Applications/Google Chrome.app/Contents/Frameworks/x/Google Chrome Helper (Renderer)\n2 2.0 /Users/a/.local/share/claude/versions/2.1.346\n", "", "", 0);
    expect(rows.map((r) => r.name)).toEqual(["Google Chrome", "claude"]);
  });
});

describe("loadWords", () => {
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
