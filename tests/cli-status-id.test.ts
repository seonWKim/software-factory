import { afterEach, describe, expect, it, vi } from "vitest";
import type { Loaded } from "../src/load-config.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { loadCommands } from "../src/cli/index.js";
import { trailLines } from "../src/cli/handlers/status/lines.js";
import { issue, newStore, system } from "./helpers/store.js";
import { buildCliWiring } from "../src/cli-wiring.js";

let current: { store: FactoryStore; clock: FakeClock };
vi.mock("../src/compose.js", async (orig) => {
  const real = await orig<typeof import("../src/compose.js")>();
  return { ...real, build: async (loaded: Loaded) => ({ store: current.store, clock: current.clock, loaded, secrets: {}, close: async () => {} }) };
});

describe("factory status <id>", () => {
  afterEach(() => vi.restoreAllMocks());

  async function run(...args: string[]) {
    const out: string[] = [], err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void out.push(l));
    vi.spyOn(console, "error").mockImplementation((l: string) => void err.push(l));
    const loaded = { root: "/x", stateDir: "/x", file: {}, config: { repo: { owner: "o", name: "r" }, local_only: true, settings: { defaults: {}, projects: {} } } } as unknown as Loaded;
    const cmd = (await loadCommands()).get("status")!;
    const code = await cmd.run(args, { name: "status", usage: "", wiring: buildCliWiring(), load: async () => loaded });
    return { code, out, err };
  }

  async function setup() {
    current = await newStore();
    const { item } = await current.store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
    return item.id as string;
  }

  it("a short ID and a full ID print the same item", async () => {
    const id = await setup();
    const short = id.replace(/^wi_/, "").slice(0, 8);
    const full = await run(id), byShort = await run(short);
    expect(byShort).toEqual(full);
    expect(byShort.code).toBe(0);
    expect(byShort.out.length).toBeGreaterThan(0);
  });

  it("the default output is one readable line per state change", async () => {
    const id = await setup();
    const { out } = await run(id.slice(3, 11));
    const changes = await current.store.listStateChanges(id as never);
    expect(out).toEqual(trailLines(changes));
    expect(out).toHaveLength(changes.length);
    for (const l of out) { expect(l).not.toContain("{"); expect(l).toContain(changes.find((c) => l.includes(c.reason))!.reason); }
  });

  it("--json keeps item, runs and state_changes", async () => {
    const id = await setup();
    const { out } = await run(id.slice(3, 11), "--json");
    const j = JSON.parse(out.join("\n"));
    expect(j.item.id).toBe(id);
    expect(j.runs).toBeInstanceOf(Array);
    expect(j.state_changes.length).toBeGreaterThan(0);
  });

  it("an unknown token exits 1 with `no work item <token>`", async () => {
    await setup();
    const r = await run("deadbeef");
    expect(r.code).toBe(1);
    expect(r.err).toEqual(["no work item deadbeef"]);
    expect(r.out).toEqual([]);
  });

  it("an ambiguous prefix exits 1 and lists the matching IDs", async () => {
    current = await newStore();
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]) ids.push((await current.store.createWorkItem(issue(n), system, { enqueue: { kind: "triage", idempotency_key: `t${n}` } })).item.id as string);
    const first = ids.map((i) => i[3]!);
    const shared = first.find((c, i) => first.indexOf(c) !== i)!;
    const r = await run(shared);
    expect(r.code).toBe(1);
    for (const id of ids.filter((i) => i[3] === shared)) expect(r.err.join("\n")).toContain(id);
  });
});
