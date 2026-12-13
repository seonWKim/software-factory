import { describe, expect, it } from "vitest";
import { type WriteCaller } from "../src/core/chat-agent-tools.js";
import { buildNowTool } from "../src/core/chat-build.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { PermissionMode } from "../src/shared/stores/permission-mode.js";
import type { UserId } from "../src/shared/types.js";
import { newStore } from "./helpers/store.js";

// "Build it now" (design 04-chat-agent): the chat's build_now write names items.command retry for a queued item and
// tasks.build for a task with no work item. It is not reversible: ask_all and ask_irreversible hold it as a card, the
// owner's Confirm runs it (the held row is the call_write row the confirm already runs, tests/held-writes.test.ts).

const OWNER = "local:owner" as UserId;
const scanner = new PatternEgressScanner(async () => []);

async function setup(mode: PermissionMode) {
  const { store } = await newStore(new FakeClock("2026-12-13T09:00:00.000Z"));
  await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: OWNER });
  const calls: [string, unknown][] = [];
  const w: WriteCaller = {
    owner: OWNER,
    declared: (id) => (["items.command", "tasks.build"].includes(id) ? { reversible: true } : null),
    call: async (id, input) => (calls.push([id, input]), { status: 200, value: { ok: true } }),
  };
  return { store, calls, tool: buildNowTool({ store, scanner, now: () => new Date("2026-11-28T09:00:00.000Z") }, w, "bn_turn") };
}

describe("build_now, the chat's \"Build it now\"", () => {
  it.each(["ask_all", "ask_irreversible"] as const)("%s holds a queued item's retry as a card and runs nothing", async (mode) => {
    const { store, calls, tool } = await setup(mode);
    const r = await tool.call({ item_id: "wi_1" });
    expect(r).toMatchObject({ ok: true, content: { outcome: "held", id: "items.command", summary: "Build wi_1 now" } });
    expect(calls).toEqual([]);
    const held = await store.listHeldWrites(10);
    expect(held.map((h) => [h.command, h.args, h.actor])).toEqual([["call write", ["items.command", JSON.stringify({ id: "wi_1", command: "retry" })], OWNER]]);
  });

  it("holds a task with no work item as tasks.build, even when the capability declares itself reversible", async () => {
    const { store, calls, tool } = await setup("ask_irreversible");
    expect(await tool.call({ task_id: "tk_1" })).toMatchObject({ ok: true, content: { outcome: "held", id: "tasks.build" } });
    expect(calls).toEqual([]);
    expect((await store.listHeldWrites(10)).map((h) => h.args)).toEqual([["tasks.build", JSON.stringify({ id: "tk_1" })]]);
  });

  it("in full mode a task builds at once as the owner, and an item's retry is still held", async () => {
    const { calls, tool } = await setup("full");
    expect(await tool.call({ task_id: "tk_1" })).toMatchObject({ ok: true, content: { outcome: "ran", id: "tasks.build" } });
    expect(calls).toEqual([["tasks.build", { id: "tk_1" }]]);
    expect(await tool.call({ item_id: "wi_1" })).toMatchObject({ ok: true, content: { outcome: "held" } });
    expect(calls).toHaveLength(1);
  });

  it("wants exactly one of item_id and task_id", async () => {
    const { tool } = await setup("ask_all");
    for (const args of [{}, { item_id: "a", task_id: "b" }, { item_id: " " }]) expect(await tool.call(args)).toMatchObject({ ok: false, error_code: "bad_args" });
  });
});
