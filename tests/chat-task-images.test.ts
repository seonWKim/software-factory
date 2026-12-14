import { describe, expect, it } from "vitest";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { ChatImage } from "../src/shared/stores/attachments.js";
import type { UserId } from "../src/shared/types.js";
import { writeAttachment } from "../src/ui/attachments-api.js";
import type { UiDeps } from "../src/ui/deps.js";
import { writeTask } from "../src/ui/tasks-api.js";
import { attach } from "../src/shared/attachments.js";
import { PROJECT_KEY, issue, newStore, system } from "./helpers/store.js";

// Chat images become an item's attachments (design 04-chat-agent, 02-attachments): a turn's checked images are stored
// when it starts, with no seq; tasks.create and items.attach with chat_image_ids copy them onto a NEW item under new
// IDs, and the chat keeps its own.

const OWNER = "local:owner@example.com" as UserId;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
const shot = (name = "shot.png"): ChatImage => ({ id: `ci_${name}`, name, media_type: "image/png", data: PNG, size_bytes: 16, created_by: OWNER });

async function setup() {
  const { store } = await newStore(new FakeClock("2026-12-12T09:00:00.000Z"));
  const d = {
    store, scanner: new PatternEgressScanner(async () => []), commands: { actor: OWNER },
    settings: { resolveProject: async () => ({ key: PROJECT_KEY }) },
  } as unknown as UiDeps;
  return { store, d };
}

describe("a chat turn's images in the store", () => {
  it("are stored at the turn's start with no seq, read by ID, and given their seq by the append", async () => {
    const { store } = await setup();
    await store.storeChatImages("s1", [shot("a.png"), shot("b.png")]);
    expect((await store.getChatImages(["ci_b.png", "ci_missing", "ci_a.png"])).map((i) => i.id)).toEqual(["ci_b.png", "ci_a.png"]);
    expect(await store.listChatMessages("s1")).toEqual([]);
    expect(await store.appendChatMessages("s1", [{ seq: 0, role: "user", content: "look", images: [shot("a.png"), shot("b.png")] }])).toBe(true);
    expect((await store.listChatMessages("s1"))[0]!.images!.map((i) => i.id)).toEqual(["ci_a.png", "ci_b.png"]);
  });

  it("are removed when the turn stores no message, but not once they have a seq", async () => {
    const { store } = await setup();
    await store.storeChatImages("s1", [shot("a.png")]);
    await store.dropChatImages(["ci_a.png"]);
    expect(await store.getChatImages(["ci_a.png"])).toEqual([]);
    await store.storeChatImages("s1", [shot("b.png")]);
    await store.appendChatMessages("s1", [{ seq: 0, role: "user", content: "x", images: [shot("b.png")] }]);
    await store.dropChatImages(["ci_b.png"]);
    expect(await store.getChatImages(["ci_b.png"])).toHaveLength(1);
  });
});

describe("tasks.create with chat_image_ids", () => {
  it("builds the task into a work item whose attachments are copies of those images, under new at_ IDs; the chat keeps its own", async () => {
    const { store, d } = await setup();
    await store.storeChatImages("s1", [shot()]);
    await store.appendChatMessages("s1", [{ seq: 0, role: "user", content: "file this", images: [shot()] }]);
    const r = await writeTask(d, { id: "tk_chat0001", words: "Fix the card", body: "Page: Tasks. The card overflows.", chat_image_ids: ["ci_shot.png"] });
    expect(r.status).toBe(200);
    const task = (await store.getTask("tk_chat0001"))!;
    expect(task.work_item_id).not.toBeNull();
    expect(task.body).toBe("Page: Tasks. The card overflows.");
    const item = (await store.getWorkItem(task.work_item_id!))!;
    expect(item.problem).toContain("The card overflows.");
    const attachments = await store.listAttachments(item.id);
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ kind: "image", name: "shot.png", media_type: "image/png", data: PNG, created_by: OWNER });
    expect(attachments[0]!.id).toMatch(/^at_/);
    expect(attachments[0]!.id).not.toBe("ci_shot.png");
    expect((await store.listChatMessages("s1"))[0]!.images!.map((i) => i.id)).toEqual(["ci_shot.png"]);
  });

  it("a retry adds no second item or copy; an unknown image is refused with nothing written", async () => {
    const { store, d } = await setup();
    await store.storeChatImages("s1", [shot()]);
    const input = { id: "tk_chat0002", words: "Fix it", chat_image_ids: ["ci_shot.png"] };
    await writeTask(d, input);
    expect((await writeTask(d, input)).status).toBe(200);
    const item = (await store.getTask("tk_chat0002"))!.work_item_id!;
    expect(await store.listAttachments(item)).toHaveLength(1);
    const bad = await writeTask(d, { id: "tk_chat0003", words: "Fix it", chat_image_ids: ["ci_nope"] });
    expect(bad.status).toBe(409);
    expect(await store.getTask("tk_chat0003")).toBeNull();
  });

  it("without chat_image_ids the task stays a plain task", async () => {
    const { store, d } = await setup();
    expect((await writeTask(d, { id: "tk_chat0004", words: "Call the bank", body: "ask about the fee" })).status).toBe(200);
    expect(await store.getTask("tk_chat0004")).toMatchObject({ work_item_id: null, body: "ask about the fee" });
  });
});

describe("items.attach with chat_image_ids", () => {
  it("copies the stored images onto a New item as new attachment rows", async () => {
    const { store, d } = await setup();
    const { item } = await store.createWorkItem(issue(1), system);
    await store.storeChatImages("s1", [shot("a.png"), shot("b.png")]);
    const r = await writeAttachment(d, { id: item.id, chat_image_ids: ["ci_a.png", "ci_b.png"] }, attach);
    expect(r.status).toBe(200);
    const rows = await store.listAttachments(item.id);
    expect(rows.map((a) => a.name).sort()).toEqual(["a.png", "b.png"]);
    expect(rows.every((a) => a.id.startsWith("at_"))).toBe(true);
    expect(await store.getChatImages(["ci_a.png", "ci_b.png"])).toHaveLength(2);
  });

  it("refuses an item past New, and an unknown image, with nothing stored", async () => {
    const { store, d } = await setup();
    const { item } = await store.createWorkItem(issue(2), system);
    await store.storeChatImages("s1", [shot()]);
    expect((await writeAttachment(d, { id: item.id, chat_image_ids: ["ci_nope"] }, attach)).status).toBe(409);
    await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "triaged", patch: { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" } });
    expect((await writeAttachment(d, { id: item.id, chat_image_ids: ["ci_shot.png"] }, attach)).status).toBe(409);
    expect(await store.listAttachments(item.id)).toEqual([]);
  });
});
