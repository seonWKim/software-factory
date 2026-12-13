// commands.list and projects.list (src/api/capabilities/commands.ts and projects.ts, design 09-api-registry): the reads
// behind the search bar and the project switcher. Read as the page reads them (the server's respond) and as the chat
// does (call_feature), so the registry's schemas and Withholder apply, over the SQLite store in memory.

import { describe, expect, it } from "vitest";
import { localWithOffset } from "../src/shared/plain-words.js";
import { REGISTRY } from "../src/api/index.js";
import { buildRegistry, callCapability, declare, type Registry } from "../src/api/registry.js";
import { object, string } from "../src/api/schema.js";
import { callFeatureTool } from "../src/core/chat-agent-tools.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { newStore } from "./helpers/store.js";

const SECRET = `ghp_${"Ab3".repeat(12)}`;

const read_at = localWithOffset("2026-12-14T09:00:00.000Z");
async function setup(api_registry?: Registry) {
  const clock = new FakeClock("2026-12-14T09:00:00.000Z");
  const { store } = await newStore(clock);
  const scanner = new PatternEgressScanner(async () => []);
  const d = { store, scanner, clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), ...(api_registry && { api_registry }) } as unknown as PauseDeps;
  const get = async (url: string) => {
    const r = await respond(d, { method: "GET", url, host: "127.0.0.1:4310" });
    return { status: r.status, value: JSON.parse(r.body) as unknown };
  };
  const chat = callFeatureTool((id, input) => callCapability(api_registry ?? REGISTRY, d, id, input, new Withholder(scanner)), () => clock.now());
  return { store, get, chat };
}

describe("commands.list", () => {
  it("answers every capability's id, description, permission, method and path, and nothing else, with none withheld", async () => {
    const { get } = await setup();
    const want = REGISTRY.capabilities.map(({ id, description, permission, method, path }) => ({ id, description, permission, method, path }));
    expect(want.map((c) => c.id)).toContain("commands.list");
    expect(await get("/api/v1/commands")).toEqual({ status: 200, value: { capabilities: want } });
  });

  it("lists the server's own registry and withholds a description the scanner flags", async () => {
    const leaky = declare({ id: "demo.read", area: "demo", description: `Use ${SECRET}`, permission: "read", method: "GET", path: "/api/v1/demo", input: object({}), output: object({ a: string() }), run: () => ({ a: "" }) });
    const { get } = await setup(buildRegistry([...REGISTRY.capabilities.filter((c) => c.id === "commands.list"), leaky]));
    const { value } = await get("/api/v1/commands");
    expect((value as { capabilities: { id: string }[] }).capabilities.map((c) => c.id)).toEqual(["commands.list", "demo.read"]);
    expect(JSON.stringify(value)).toContain("[withheld: ");
    expect(JSON.stringify(value)).not.toContain(SECRET);
  });

  it("is read by the chat's call_feature, which names the rows it cut", async () => {
    const { chat } = await setup();
    const r = await chat.call({ id: "commands.list", fields: ["id"] });
    const first = REGISTRY.capabilities.slice(0, 20).map((c) => ({ id: c.id }));
    expect(r).toEqual({ ok: true, content: { id: "commands.list", read_at, result: { capabilities: first }, trimmed: [{ field: "capabilities", shown: 20, total: REGISTRY.capabilities.length }] } });
  });
});

describe("projects.list", () => {
  it("answers the active projects as slug and name, or the archived ones, to the page and the chat", async () => {
    const { store, get, chat } = await setup();
    for (const [id, name] of [["pj_00000001", "Menu app"], ["pj_00000002", "Old site"]] as const) {
      expect(await store.createProject({ id, name, created_by: "anonymous" as never })).toMatchObject({ ok: true });
    }
    await store.archiveProject("pj_00000002");
    const active = { projects: [{ slug: "menu-app", name: "Menu app" }] };
    expect(await get("/api/v1/projects")).toEqual({ status: 200, value: active });
    expect(await get("/api/v1/projects?archived=false")).toEqual({ status: 200, value: active });
    expect(await get("/api/v1/projects?archived=true")).toEqual({ status: 200, value: { projects: [{ slug: "old-site", name: "Old site" }] } });
    expect((await get("/api/v1/projects?archived=maybe")).status).toBe(400);
    expect(await chat.call({ id: "projects.list" })).toEqual({ ok: true, content: { id: "projects.list", read_at, result: active } });
  });
});
