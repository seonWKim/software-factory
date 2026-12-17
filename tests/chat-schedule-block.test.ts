// A schedule YAML block pasted into a chat message (design 04-chat-agent, 08-schedules-manage): one valid block makes one
// held schedules.add card, `sch_<turn id>`, in every permission mode and with no model call; a block that fails the
// add's checks makes no card and the reply gives the reason.

import { describe, expect, it } from "vitest";
import { chatTurn } from "../src/core/chat-agent.js";
import { ChatToolBroker, type WriteCaller } from "../src/core/chat-agent-tools.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider } from "../src/shared/llm-provider.js";
import { PERMISSION_MODES } from "../src/shared/stores/permission-mode.js";
import type { UserId } from "../src/shared/types.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner" as UserId;
const BLOCK = "title: Tidy the docs\ncadence: daily\nspec: \"09:00\"\nzone: Asia/Seoul\naction: build\nbody: Tidy docs/\ntoken_cap: 5000";
const paste = (block = BLOCK) => `Add this one:\n\`\`\`yaml\n${block}\n\`\`\``;

async function setup(mode: (typeof PERMISSION_MODES)[number]) {
  const { store } = await newStore(new FakeClock("2026-12-17T09:00:00.000Z"));
  await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: OWNER });
  const calls: [string, unknown][] = [];
  const writes: WriteCaller = { owner: OWNER, declared: (id) => (id === "schedules.add" ? { reversible: true } : null), call: async (id, input) => (calls.push([id, input]), { status: 200, value: {} }) };
  const llm: LLMProvider = { async complete() { throw new Error("a pasted block makes no model call"); } };
  const turn = (text: string, id = "ct_1") => chatTurn({ store, llm, broker: new ChatToolBroker([]), scanner: new PatternEgressScanner(async () => []), clock: new FakeClock("2026-12-17T09:00:00.000Z"), newTurnId: () => id, writes }, "s1", text);
  return { store, calls, turn };
}

describe("a pasted schedule block", () => {
  it.each(PERMISSION_MODES)("becomes one held schedules.add card with the card line in %s", async (mode) => {
    const { store, calls, turn } = await setup(mode);
    const r = await turn(paste());
    const held = await store.listHeldWrites(10);
    expect(held).toHaveLength(1);
    expect(r).toMatchObject({ ok: true, held: [{ id: held[0]!.id, tool: "call_write", summary: "When daily 09:00 (Asia/Seoul) → do build Tidy the docs: risk low, spend cap 5,000 tokens." }] });
    expect(held[0]!.args).toEqual(expect.arrayContaining(["schedules.add"]));
    expect(JSON.stringify(held[0]!.args)).toContain("sch_ct_1");
    expect(calls).toEqual([]); // held: nothing is added until Confirm
  });

  it("sent again as the same turn holds nothing more", async () => {
    const { store, turn } = await setup("ask_all");
    const first = await turn(paste());
    const again = await turn(paste());
    expect(await store.listHeldWrites(10)).toHaveLength(1); // the same key: one card, one ID, so Confirm adds one schedule
    expect((again as { held?: { id: string }[] }).held?.[0]?.id).toBe((first as { held?: { id: string }[] }).held?.[0]?.id);
  });

  it.each([
    ["a cadence that is refused", BLOCK.replace("daily", "hourly"), /cadence/],
    ["a missing action", BLOCK.replace("action: build\n", ""), /missing action/],
    ["a nested value", `${BLOCK}\n  deep: 1`, /nested/],
    ["an unknown key", `${BLOCK}\nowner: me`, /unknown key/],
  ])("makes no card for %s, and the reply gives the reason", async (_name, block, reason) => {
    const { store, calls, turn } = await setup("ask_all");
    const r = await turn(paste(block));
    expect(r).toMatchObject({ ok: true, reply: expect.stringMatching(reason) });
    expect(r).not.toHaveProperty("held");
    expect(await store.listHeldWrites(10)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("makes no card for two blocks in one message", async () => {
    const { store, turn } = await setup("ask_all");
    expect(await turn(`${paste()}\n${paste()}`)).toMatchObject({ ok: true, reply: expect.stringContaining("one schedule block") });
    expect(await store.listHeldWrites(10)).toEqual([]);
  });
});
