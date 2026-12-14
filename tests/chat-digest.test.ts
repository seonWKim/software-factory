// Which messages are sent with the factory's digest (design 04-chat-agent, src/core/chat-digest.ts), and the digest's
// read: its size cap, its time, and a failed read. The turn that uses it: tests/chat-agent.test.ts, tests/api-chat.test.ts.

import { describe, expect, it } from "vitest";
import { localWithOffset } from "../src/shared/plain-words.js";
import { asksForStatus, digestMessages, namingMergedTotal, readDigest, readFor } from "../src/core/chat-digest.js";
import { CALL_FEATURE_MAX_CHARS } from "../src/core/trim-result.js";

const AT = new Date("2026-12-12T09:00:00.000Z");

describe("asksForStatus", () => {
  it.each([
    // The three questions of the plan, as written and as typed.
    "How's it going?", "how’s it going", "hows it going", "how is it going", "how it is going", "hey, how's it going today?", "how are things", "how are we doing", "what's going on", "whats up", "status", "give me a status update", "any updates?",
    "What needs me today?", "what needs me", "whats needs me", "anything waiting for me?", "what's waiting on me", "what do i need to do", "what should I do next?", "what needs my attention", "what do you need from me",
    "What's waiting to merge?", "waiting to merge", "what is ready to merge", "anything to merge?", "what can i merge", "which items are waiting to merge",
    // The same read answers these.
    "What merged today", "what got merged today?", "how many items merged today", "how loaded are we", "how busy is the factory", "what is running now",
    "Which items are waiting to merge, and which passed review?", "Is main green? If not, which test fails?", "Is main green?", "is main broken", "메인 초록이야?",
    "What is the load on this Mac, and what uses it?", "is this mac slow", "what's next",
    // Typos.
    "hwo is it going", "how's it goign", "hows it goin", "waht needs me", "what nees me today", "whats wating to merge", "waiting to mereg", "what mergd today", "staus",
    // The message box's commands, today's and with their words.
    "/overview.brief", "Command: /overview.brief\n\nWhat needs me", "Open page: /work\n\nhow's it going",
  ])("matches %j", (text) => expect(asksForStatus(text)).toBe(true));

  it.each([
    "지금 어때", "지금 어때?", "어때", "요즘 어떄", "어떻게 돼가?", "어떻게 되고 있어", "잘 돼가?", "상황 알려줘", "진행 상황 어때", "지금 뭐 하고 있어?",
    "뭐 해야 돼", "뭐해야되", "뭐 해야 해?", "오늘 뭐 해야 하지", "내가 해야 할 일 뭐야", "내가 할 거 있어?", "내가 봐야 할 거", "승인할 거 있어?", "나 기다리는 거 뭐 있어",
    "머지 기다리는 거", "머지 기다리는 거 있어?", "머지할 거 뭐 있어", "merge 대기중인 PR", "오늘 머지된 거", "오늘 뭐 머지됐어?", "얼마나 바빠?", "지금 바빠",
    "머지 기다리는 거".normalize("NFD"),
  ])("matches %j", (text) => expect(asksForStatus(text)).toBe(true));

  it.each([
    "", "hi", "What can you do?", "explain what features we have", "Why is wi_95bc8df1 stuck?", "add a task: show how it's going on the start page", "how's it going with the calendar sync",
    "what needs me to change the theme", "Turn this into a workflow: every morning list what needs me. Show me the plan, don't create it yet.", "merge it", "approve what is waiting to merge",
    "What merged in the last 2 hours?", "What failed recently, and why?", "Is main green after I change the theme?", "load the page on this mac",
    "What did I decide about auto_merge_max_tier and when?", "what are my tasks", "Command: /items.list\n\nWork items", "/overview.read", "About item: Cache the spend page\n\nhow's it going",
    "머지 해줘", "이 디자인 어때", "할 일 추가해줘", "내 할 일 보여줘", "캘린더 연동은 어떻게 해", "왜 머지가 안 됐어", "이거 승인해줘", "테마 바꿔줘",
  ])("does not match %j", (text) => expect(asksForStatus(text)).toBe(false));
});

describe("readFor", () => {
  it.each([
    ["How's it going?", "overview.brief", {}],
    ["What did I decide about auto_merge_max_tier and when?", "settings.history", { key: "auto_merge_max_tier" }],
    ["what is the auto merge max tier now", "settings.history", { key: "auto_merge_max_tier" }],
    ["auto_merge_max_tier 언제 바꿨어?", "settings.history", { key: "auto_merge_max_tier" }],
    ["Which schedules or workflows ran today, and what did they do?", "schedules.today", {}],
  ])("%j is sent with %s", (text, id, input) => expect(readFor(text)).toEqual({ id, input }));

  it.each([
    ["Which items merged in the last two hours?", 2], ["what merged in the last 2 hours", 2], ["what landed over the past hour?", 1], ["What merged in the last 30 minutes?", 0.5], ["anything merged within 90 min", 1.5],
    ["which PRs merged in the last 1 hour and 30 minutes", 1.5], ["did anything merge in the last half hour?", 0.5], ["merged in the last couple of hours", 2], ["what shipped in the last 24h", 24],
    ["최근 2시간 동안 머지된 거 뭐야?", 2], ["지난 두 시간 머지된 거", 2], ["최근 30분 머지된 항목", 0.5], ["한 시간 안에 병합된 거 있어?", 1], ["1시간 30분 동안 머지된 거", 1.5], ["지난 한 시간 반 동안 뭐 머지됐어", 1.5],
    ["최근 2시간 동안 머지된 거 뭐야?".normalize("NFD"), 2],
  ])("%j is sent with items.merged of that window", (text, hours) => expect(readFor(text)).toEqual({ id: "items.merged", input: { hours } }));

  it.each([
    "When everything queued is merged, what will the factory look like?", "What will the factory look like when everything is merged?", "what will change when the queue is done", "once it all merges, what changes?", "how will gongbang look after everything queued is merged",
    "when evrything queued is mergd, what will the factory look like", "큐에 있는 거 다 머지되면 공장이 어떻게 돼?", "전부 머지되면 뭐가 달라져?", "다 끝나면 팩토리 어떤 모습이야",
  ])("%j is sent with items.plans", (text) => expect(readFor(text)).toEqual({ id: "items.plans", input: {} }));

  it.each(["when is everything merged", "다 머지해줘", "what will the factory look like when I change the theme", "what's next"])("%j is not", (text) => expect(readFor(text)?.id).not.toBe("items.plans"));

  it.each(["What merged today?", "오늘 머지된 거"])("%j stays the digest's merged_today", (text) => expect(readFor(text)?.id).toBe("overview.brief"));

  it.each(["what failed in the last 2 hours", "why was wi_1 merged", "2시 30분에 머지된 거 되돌려줘", "what is the last merged item", "최근 2시간 동안 실패한 거"])("%j names no window of merges", (text) => expect(readFor(text)).toBeNull());

  it.each(["What can you do?", "which mode is the dark theme in", "Command: /settings.set\n\nauto_merge_max_tier", "About item: x\n\nwhat is auto_merge_max_tier", "add a schedule that runs today"])(
    "%j is sent with no read", (text) => expect(readFor(text)).toBeNull());

  it("the model gets the call the read stands for, with its input, so it does not ask again", async () => {
    const text = await readDigest(async () => ({ status: 200, value: {} }), AT, { id: "settings.history", input: { key: "review_time" } });
    expect(JSON.parse(digestMessages(text!)[0]!.tool_calls![0]!.arguments)).toEqual({ id: "settings.history", input: { key: "review_time" } });
  });
});

describe("namingMergedTotal", () => {
  const digest = (total: number, id = "items.merged") => JSON.stringify({ id, result: { total, says: `${total} items merged in the last 2 hours, since today 04:30.`, items: [] } });

  it.each([["9 items merged.", 5], ["These merged in the last 5 hours: a, b.", 5], ["Since 04:05: a and b.", 5], ["Two hours: a, b.", 2], ["a and b merged.", 0]])("%j does not say the total %d: the read's sentence follows it", (reply, total) =>
    expect(namingMergedTotal(reply, digest(total))).toBe(`${reply}\n\n${total} items merged in the last 2 hours, since today 04:30.`));

  it.each([["5 items merged: a.", 5], ["Five merged.", 5], ["최근 2시간 동안 5개가 머지됐어요.", 5], ["Nothing merged.", 0], ["머지된 항목이 없어요.", 0]])("%j says the total %d and stays", (reply, total) => expect(namingMergedTotal(reply, digest(total))).toBe(reply));

  it("leaves a turn with another read, or none, alone", () => {
    expect(namingMergedTotal("9.", digest(5, "overview.brief"))).toBe("9.");
    expect(namingMergedTotal("9.", undefined)).toBe("9.");
  });
});

describe("readDigest", () => {
  it("answers the digest marked with its feature and the time it was read", async () => {
    const text = await readDigest(async (id) => ({ status: 200, value: { asked: id } }), AT);
    expect(JSON.parse(text!)).toEqual({ id: "overview.brief", read_at: localWithOffset("2026-12-12T09:00:00.000Z"), result: { asked: "overview.brief" } });
  });

  it("keeps a digest under a tool result's cap, naming the list it cut", async () => {
    const items = Array.from({ length: 200 }, (_, n) => ({ id: n, why: "x".repeat(200) }));
    const text = (await readDigest(async () => ({ status: 200, value: { needs_you: { total: 200, items } } }), AT))!;
    expect(text.length).toBeLessThanOrEqual(CALL_FEATURE_MAX_CHARS);
    const digest = JSON.parse(text) as { result: { needs_you: { total: number; items: unknown[] } }; trimmed: unknown };
    expect(digest.result.needs_you.total).toBe(200);
    expect(digest.trimmed).toEqual([{ field: "needs_you.items", shown: digest.result.needs_you.items.length, total: 200 }]);
  });

  it("answers null when the read is refused, throws, or is too large with no list to cut", async () => {
    expect(await readDigest(async () => ({ status: 500, value: { error: "no" } }), AT)).toBeNull();
    expect(await readDigest(async () => { throw new Error("store is down"); }, AT)).toBeNull();
    expect(await readDigest(async () => ({ status: 200, value: { text: "x".repeat(CALL_FEATURE_MAX_CHARS + 1) } }), AT)).toBeNull();
  });
});
