import { describe, expect, it } from "vitest";
import { HELD_CAPABILITIES } from "../src/controller/units/commands/held-writes.js";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import { ChatToolBroker, addTaskTool } from "../src/core/chat-agent-tools.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import type { ChatImage } from "../src/shared/stores/attachments.js";
import type { UserId } from "../src/shared/types.js";
import type { UiDeps } from "../src/ui/deps.js";
import { writeTask } from "../src/ui/tasks-api.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";

// "File this" with a pasted screenshot (design 04-chat-agent): add_task with with_images passes the turn's images, so one
// turn makes one work item with the picture attached.

const OWNER = "local:owner@example.com" as UserId;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
const shot = (name = "shot.png"): ChatImage => ({ id: `ci_${name}`, name, media_type: "image/png", data: PNG, size_bytes: 16, created_by: OWNER });
const scanner = new PatternEgressScanner(async () => []);
const BODY = "Page: Tasks. The card overflows. Parts: Card, Button (design-system/components.md).";

async function setup(mode = "full") {
  const { store } = await newStore(new FakeClock("2026-12-12T09:00:00.000Z"));
  await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify(mode), actor: "local:owner" });
  const ui = { store, scanner, commands: { actor: OWNER }, settings: { resolveProject: async () => ({ key: PROJECT_KEY }) } } as unknown as UiDeps;
  const calls: { id: string; input: Record<string, unknown> }[] = [];
  const writes = {
    owner: OWNER, declared: () => null,
    call: async (id: string, input: Record<string, unknown>) => { calls.push({ id, input }); return writeTask(ui, input); },
  };
  return { store, writes, calls };
}

function scripted(args: unknown): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  const steps: Partial<LLMResponse>[] = [{ tool_calls: [{ id: "c1", name: "add_task", arguments: JSON.stringify(args) }] }, { text: "Filed." }];
  return { seen, async complete(req) { seen.push(req); return { text: "", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0 }, ...steps[seen.length - 1]! }; } };
}

const deps = (store: Awaited<ReturnType<typeof setup>>["store"], llm: LLMProvider, writes: unknown): ChatDeps =>
  ({ store, llm, broker: new ChatToolBroker([]), scanner, clock: new FakeClock(), newTurnId: () => "ct_00000001", writes } as ChatDeps);

describe("File this with a pasted screenshot", () => {
  it("makes one work item with the picture attached in one turn", async () => {
    const { store, writes, calls } = await setup();
    const llm = scripted({ words: "Fix the overflowing card", body: BODY, with_images: true });
    expect(await chatTurn(deps(store, llm, writes), "s1", "file this", [shot()])).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: "tasks.create", input: { id: "tk_ct_00000001", body: BODY, chat_image_ids: ["ci_shot.png"] } });
    const task = (await store.getTask("tk_ct_00000001"))!;
    const attachments = await store.listAttachments(task.work_item_id!);
    expect(attachments.map((a) => [a.name, a.data])).toEqual([["shot.png", PNG]]);
    expect((await store.getWorkItem(task.work_item_id!))!.problem).toContain("The card overflows");
    expect((await store.listChatMessages("s1"))[0]!.images!.map((i) => i.id)).toEqual(["ci_shot.png"]);
  });

  it("without with_images passes no image: a plain task", async () => {
    const { store, writes, calls } = await setup();
    await chatTurn(deps(store, scripted({ words: "Call the bank", body: "the fee" }), writes), "s1", "add this", [shot()]);
    expect(calls).toEqual([]);
    expect(await store.getTask("tk_ct_00000001")).toMatchObject({ work_item_id: null, body: "the fee" });
  });

  it("a turn that stores no message removes its images", async () => {
    const { store, writes } = await setup();
    const llm: LLMProvider = { complete: async () => { throw new Error("down"); } };
    await expect(chatTurn(deps(store, llm, writes), "s1", "look", [shot()])).rejects.toThrow("down");
    expect(await store.getChatImages(["ci_shot.png"])).toEqual([]);
  });

  it("a flagged image name is withheld, as today, and never stored", async () => {
    const { store, writes } = await setup();
    const leaky = { ...shot("ghp_" + "Ab3".repeat(12) + ".png"), id: "ci_leaky" };
    const r = await chatTurn(deps(store, scripted({ words: "x" }), writes), "s1", "file this", [leaky]);
    expect(r).toMatchObject({ ok: true, images_withheld: [leaky.name] });
    expect(await store.getChatImages(["ci_leaky"])).toEqual([]);
  });
});

describe("add_task's inputs and the held write", () => {
  it("takes words, body, with_images and anyway, and the prompt asks for the page, what is wrong and the design-system parts", async () => {
    const { store } = await setup();
    const tool = addTaskTool({ store, scanner }, "ct_1");
    expect(Object.keys((tool.descriptor.input_schema as { properties: object }).properties)).toEqual(["words", "body", "with_images", "anyway"]);
    expect(CHAT_SYSTEM).toMatch(/file this[^.]*with_images[^.]*body[^.]*page[^.]*what is wrong[^.]*design-system\/components\.md/);
  });

  it("with_images true but no image in the turn passes none; a bad with_images is refused", async () => {
    const { store, writes, calls } = await setup();
    const tool = addTaskTool({ store, scanner }, "ct_1", [], writes.call);
    expect(await tool.call({ words: "Fix", with_images: true })).toMatchObject({ ok: true, content: { outcome: "added" } });
    expect(calls).toEqual([]);
    expect(await tool.call({ words: "Fix", with_images: "yes" })).toMatchObject({ ok: false, error_code: "bad_args" });
  });

  it("a held add_task keeps the image IDs, and its confirm files the item with them", async () => {
    const { store, writes, calls } = await setup("ask_all");
    await store.storeChatImages("s1", [shot()]);
    const tool = addTaskTool({ store, scanner }, "ct_1", ["ci_shot.png"], writes.call);
    const r = await tool.call({ words: "Fix the card", body: BODY, with_images: true });
    expect(r).toMatchObject({ ok: true, content: { outcome: "held" } });
    expect(calls).toEqual([]);
    const [held] = await store.listHeldWrites(10);
    expect(held).toMatchObject({ command: "task add", args: ["Fix the card", BODY, "ci_shot.png"] });
    const posted: unknown[] = [];
    await HELD_CAPABILITIES["task add"]!.run(async (input) => (posted.push(input), { status: 200, value: {} }), held!);
    expect(posted).toEqual([{ id: held!.key, words: "Fix the card", body: BODY, chat_image_ids: ["ci_shot.png"] }]);
  });

  it("a held task with only words confirms as before", async () => {
    const posted: unknown[] = [];
    await HELD_CAPABILITIES["task add"]!.run(async (input) => (posted.push(input), { status: 200, value: {} }), { id: "h", command: "task add", key: "tk_x", args: ["call the bank"] } as never);
    expect(posted).toEqual([{ id: "tk_x", words: "call the bank" }]);
  });
});
