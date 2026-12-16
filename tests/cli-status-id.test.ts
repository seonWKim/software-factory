import { afterEach, describe, expect, it, vi } from "vitest";
import type { Loaded } from "../src/load-config.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { loadCommands } from "../src/cli/index.js";
import { trailLines } from "../src/cli/handlers/status/lines.js";
import { human, issue, newStore, system } from "./helpers/store.js";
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
    const { item } = await current.store.createWorkItem(issue(1), human, { enqueue: { kind: "triage", idempotency_key: "t1" } });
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

  it("the default output is a title line, then one readable line per state change", async () => {
    const id = await setup();
    const { out } = await run(id.slice(3, 11));
    const changes = await current.store.listStateChanges(id as never);
    const item = (await current.store.getWorkItem(id as never))!;
    expect(out).toEqual(trailLines(changes, { title: item.title, id, verdicts: [] }));
    expect(out[0]).toBe(`${item.title || "(no title)"} (${id.slice(3, 11)})`);
    expect(out).toHaveLength(changes.length + 1);
    expect(out.join("\n")).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(out.join("\n")).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
    expect(out[1]).toMatch(/^\w{3}, \w{3} \d{1,2}, \d{1,2}:\d{2} [AP]M {2}New {2}Created by you$/);
  });

  it("a change without a stage move reads (no change), and a verdict shows its word", () => {
    const lines = trailLines(
      [{ id: "c1", at: "2026-12-05T15:14:06.847Z", actor: system, reason: "lease_expired", changes: {} }, { id: "c2", at: "2026-12-05T15:14:42.072Z", actor: human, reason: "human_verdict", changes: {} }],
      { title: null, id: "wi_adb576cd1111", verdicts: [{ state_change_id: "c2", verdict: "accept" }] },
    );
    expect(lines[0]).toBe("(no title) (adb576cd)");
    expect(lines[1]).toMatch(/\(no change\) {2}The step stopped responding, so the factory took it back and will try again$/);
    expect(lines[2]).toMatch(/\(no change\) {2}You recorded a verdict: accept$/);
  });

  it("a last Tokens used line shows only when token_cost is above 0, in the dashboard's M and k form", () => {
    const change = [{ id: "c1", at: "2026-12-05T15:14:06.847Z", actor: system, reason: "lease_expired", changes: {} }];
    const base = { title: null, id: "wi_adb576cd1111" };
    const plain = trailLines(change, base);
    expect(trailLines(change, { ...base, token_cost: 0 })).toEqual(plain);
    for (const [n, text] of [[1200000, "1.2M"], [29285, "29.3k"], [999, "999"], [38521431, "38.5M"]] as const) {
      expect(trailLines(change, { ...base, token_cost: n })).toEqual([...plain, `Tokens used: ${text}`]);
    }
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
