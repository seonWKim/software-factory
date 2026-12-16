import { describe, expect, it } from "vitest";
import { DECLARATIONS } from "../src/api/index.js";
import { CHAT_DENIED, CHAT_WRITE_DENIED, permissionGate } from "../src/core/authorize.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { LLMProvider, LLMRequest } from "../src/shared/llm-provider.js";
import { PERMISSION_MODES } from "../src/shared/stores/permission-mode.js";
import type { UserId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { cleanScanner, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// call_write in `full` holds unless the capability declares `without_asking` (design 08-permissions).

const gate = (mode: (typeof PERMISSION_MODES)[number], capability: string | undefined, extra: { reversible?: boolean; without_asking?: boolean } = {}) =>
  permissionGate({
    mode, reversible: extra.reversible, origin: "agent", in_chat_turn: true, command: "call write", chat_tool: "call_write",
    ...(capability !== undefined && { capability }), ...(extra.without_asking !== undefined && { without_asking: extra.without_asking }),
  });

describe("call_write and without_asking", () => {
  it("refuses the four chat capabilities in every mode", () => {
    for (const id of ["chat.held", "chat.command", "chat.send", "chat.continue"]) {
      expect(CHAT_DENIED).toContain(id);
      for (const mode of PERMISSION_MODES) expect(gate(mode, id, { without_asking: true })).toEqual({ outcome: "refuse", reason: CHAT_WRITE_DENIED });
    }
  });

  it("holds land.branch, standing.write and coordinator.answer in full, and in ask modes", () => {
    for (const id of ["land.branch", "standing.write", "coordinator.answer"]) {
      for (const mode of PERMISSION_MODES) expect(gate(mode, id)).toEqual({ outcome: "hold" });
    }
  });

  it("holds a capability that declares nothing in full, even a reversible one", () => {
    expect(gate("full", "notes.any")).toEqual({ outcome: "hold" });
    expect(gate("full", "contexts.set", { reversible: true })).toEqual({ outcome: "hold" });
    expect(gate("full", "tasks.build", { without_asking: false })).toEqual({ outcome: "hold" });
  });

  it("runs in full when the capability declares without_asking; the ask modes decide as before", () => {
    expect(gate("full", "notes.any", { without_asking: true })).toEqual({ outcome: "run" });
    expect(gate("ask_all", "notes.any", { without_asking: true })).toEqual({ outcome: "hold" });
    expect(gate("ask_irreversible", "notes.any", { without_asking: true })).toEqual({ outcome: "hold" });
    expect(gate("ask_irreversible", "notes.any", { without_asking: true, reversible: true })).toEqual({ outcome: "run" });
  });

  it("pins the capabilities that run in full without asking; building, deleting and schedules writes stay held", () => {
    const declared = DECLARATIONS.filter((c) => c.without_asking === true).map((c) => c.id).sort();
    expect(declared).toEqual([
      "appearance.write", "calendar.local-event-add", "calendar.local-event-edit", "items.attach",
      "tasks.body", "tasks.done", "tasks.edit", "tasks.project", "tasks.sub",
    ]);
    const held = ["tasks.build", "tasks.chat-build", "tasks.create-in-project", "tasks.create", "tasks.delete", "tasks.reopen"];
    for (const id of held) {
      const c = DECLARATIONS.find((d) => d.id === id);
      expect(c, id).toBeDefined();
      expect(c?.without_asking, id).toBeUndefined();
    }
    const scheduleWrites = DECLARATIONS.filter((c) => c.id.startsWith("schedules.") && c.method === "POST");
    expect(scheduleWrites.map((c) => c.id)).toContain("schedules.enable");
    for (const c of scheduleWrites) expect(c.without_asking, c.id).toBeUndefined();
  });

  it("holds contexts.set in ask_irreversible now that it declares nothing reversible", () => {
    expect(gate("ask_irreversible", "contexts.set")).toEqual({ outcome: "hold" });
  });
});

// Through chat.send, so the answer comes from the chat's own `writes.declared` over the real registry.
describe("call_write of a permission source capability", () => {
  const OWNER = "local:owner" as UserId;
  const USAGE = { input_tokens: 1, output_tokens: 1, cost_usd: null };
  const SOURCE_IDS = DECLARATIONS.filter((c) => c.permission === "source" && c.method === "POST").map((c) => c.id);

  /** One chat turn whose model calls call_write once per id: what each call answered, and the writes held. */
  async function turn(ids: readonly string[], settings: Record<string, unknown>) {
    const clock = new FakeClock("2026-12-13T09:00:00.000Z");
    const { store } = await newStore(clock);
    await store.claimOwner(OWNER);
    for (const [key, value] of Object.entries(settings)) await store.setSettingOverride({ key, project: "", value: JSON.stringify(value), actor: OWNER });
    const seen: LLMRequest[] = [];
    const llm: LLMProvider = {
      complete: async (req) => (seen.push(req), seen.length > 1 ? { stop_reason: "end", text: "Done.", usage: USAGE } : {
        stop_reason: "end", text: "", usage: USAGE, tool_calls: ids.map((id) => ({ id: `c_${id}`, name: "call_write", arguments: JSON.stringify({ id, input: {} }) })),
      }),
    };
    const pauses: UiPauses = { principal: async () => OWNER, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent };
    const d = {
      store, scanner: cleanScanner, clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses,
      settings: { ask: { llm, log: silent }, base: { file: {}, layers: { defaults: {}, projects: {} } }, resolveProject: async () => null } as unknown as UiSettings,
      commands: { actor: OWNER, source: "config", token: "" },
    } as unknown as PauseDeps;
    const sent = await respond(d, {
      method: "POST", url: "/api/v1/chat/send", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken, body: JSON.stringify({ text: "do it" }),
    });
    expect(JSON.parse(String(sent.body))).toMatchObject({ outcome: "answered" });
    return { second: JSON.stringify(seen[1]), held: (await store.listHeldWrites(50)).map((h) => [h.args[0], h.mode]) };
  }

  it.each([
    ...PERMISSION_MODES.map((mode) => ({ name: mode as string, mode, settings: { permission_mode: mode } as Record<string, unknown> })),
    { name: "a Keep going window", mode: "full", settings: { permission_mode: "ask_all", permission_window: { id: "win_1", mode: "full", ends_at: "2026-12-13T10:00:00.000Z" } } },
  ])("is refused as not found in $name, while an owner write in the same turn is held", async ({ mode, settings }) => {
    expect(SOURCE_IDS).toEqual(expect.arrayContaining(["activity.ingest", "activity.steps"]));
    const { second, held } = await turn([...SOURCE_IDS, "contexts.set"], settings);
    for (const id of SOURCE_IDS) expect(second).toContain(`No POST feature ${id}.`);
    expect(held).toEqual([["contexts.set", mode]]);
  });
});
