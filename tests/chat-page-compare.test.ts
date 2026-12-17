// The chat compares a mockup with the page (design 04-chat-agent, RFC 0028 P11): page_capture calls pages.capture and its
// PNG goes to the model as image input after that step's tool results, scanned first as the owner's images are; a picture
// the scan flags is withheld and named. No picture is stored in the session, and a turn that sent one keeps no trajectory.
// A scripted fake model and a fake pages.capture caller: no Chrome and no live model run here.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHAT_TURN_TOKEN_BUDGET, type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { ChatToolBroker, type FeatureCaller, chatToolsOf } from "../src/core/chat-agent-tools.js";
import { PAGE_CAPTURE, pageCaptureTool } from "../src/core/chat-tool-call.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { LLMProvider, LLMRequest, LLMResponse, LLMToolCall } from "../src/shared/llm-provider.js";
import type { ChatImage } from "../src/shared/stores/attachments.js";
import type { UserId } from "../src/shared/types.js";
import { newStore } from "./helpers/store.js";

type Step = Omit<LLMResponse, "usage" | "stop_reason"> & Partial<Pick<LLMResponse, "usage" | "stop_reason">>;
const SECRET = ["sk", "live", "PAGEPICTURESECRET0123456789"].join("_");
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PAGE_PNG = Buffer.from([...PNG_HEAD, 7, 7, 7]).toString("base64");
/** A page picture whose png text chunk holds a known secret: the scan flags it as it would an owner image. */
const LEAKY_PNG = Buffer.concat([Buffer.from(PNG_HEAD), Buffer.from(`tEXtComment\0${SECRET}`, "latin1")]).toString("base64");
const MOCKUP: ChatImage = { id: "img_mockup", name: "mockup.png", media_type: "image/png", data: Buffer.from([...PNG_HEAD, 1, 2, 3]).toString("base64"), size_bytes: 11, created_by: "local:owner" as UserId };

/** The four differences seeded between the mockup and the page, and the replayed reply that lists them. */
const SEEDED = ["Add task button", "sidebar width", "heading font", "empty state text"];
const REPLAY = ["The page differs from your mockup:", "- The Add task button sits left, not right.", "- The sidebar width is 240px, not 200px.", "- The heading font is smaller.", "- The empty state text is missing."].join("\n");

function scripted(steps: Step[], rest?: (n: number) => Step): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(structuredClone(req));
      const s = steps[seen.length - 1] ?? rest?.(seen.length) ?? { text: "out of script" };
      return { stop_reason: "end", usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0.01 }, ...s };
    },
  };
}

let callN = 0;
const call = (name: string, args: unknown): LLMToolCall => ({ id: `c_${++callN}`, name, arguments: JSON.stringify(args) });
const capture = (page = "tasks", width = 1280, theme = "light"): Step => ({ text: "", tool_calls: [call(PAGE_CAPTURE, { page, width, theme })] });

/** The tools turnRunner's broker serves for the feature map: the data tools, then page_capture. */
const toolsOf = (caller: FeatureCaller) => [...chatToolsOf(() => null, caller, () => new Date()), pageCaptureTool(caller)];

async function deps(llm: LLMProvider, png = PAGE_PNG) {
  const clock = new FakeClock("2026-12-17T09:00:00.000Z");
  const { store } = await newStore(clock);
  const captured: unknown[] = [];
  const caller: FeatureCaller = async (id, input) => {
    if (id !== "pages.capture") return { status: 404, value: { error: `No feature ${id}.` } };
    captured.push(input);
    return { status: 200, value: { png, width: input.width, theme: input.theme } };
  };
  const broker = new ChatToolBroker(toolsOf(caller));
  const d: ChatDeps = { store, llm, broker, clock, scanner: new PatternEgressScanner(async () => [SECRET]), newTurnId: () => "ct_page" };
  return { d, store, captured };
}

/** The images of every message the model got in one request, by role, in order. */
const imagesOf = (req: LLMRequest) => req.messages.flatMap((m) => (m.images ?? []).map((i) => ({ role: m.role, data: i.data })));

describe("page_capture in a chat turn", () => {
  it("sends the page's PNG beside the owner's mockup, after the tool results, and the replayed reply names the seeded differences", async () => {
    const llm = scripted([capture(), { text: REPLAY }]);
    const { d, store, captured } = await deps(llm);
    const r = await chatTurn(d, "cs_1", "How does the Tasks page differ from my mockup?", [MOCKUP]);
    expect(r.ok).toBe(true);
    expect(captured).toEqual([{ page: "tasks", width: 1280, theme: "light" }]);
    // The second call holds the mockup on the owner's message, then the tool result, then the page picture on a user message.
    const second = llm.seen[1]!;
    expect(imagesOf(second)).toEqual([{ role: "user", data: MOCKUP.data }, { role: "user", data: PAGE_PNG }]);
    const tool = second.messages.findIndex((m) => m.role === "tool");
    const picture = second.messages.findIndex((m) => m.images?.some((i) => i.data === PAGE_PNG));
    expect(tool).toBeGreaterThan(-1);
    expect(picture).toBe(tool + 1);
    expect(second.messages[tool]!.content).not.toContain(PAGE_PNG);
    expect(second.messages[tool]!.content).toContain("sent after these tool results as an image");
    // The replay: at least 3 of the 4 seeded differences are named.
    const reply = r.ok ? r.reply : "";
    expect(SEEDED.filter((s) => reply.toLowerCase().includes(s.toLowerCase())).length).toBeGreaterThanOrEqual(3);
    // The session holds no page picture: only the owner's mockup, and no tool text carries the bytes.
    const stored = await store.listChatMessages("cs_1");
    expect(stored.flatMap((m) => (m.images ?? []).map((i) => i.data))).toEqual([MOCKUP.data]);
    expect(stored.some((m) => m.content.includes(PAGE_PNG))).toBe(false);
  });

  it("withholds a picture the scan flags, names it, and sends it to no model call", async () => {
    const llm = scripted([capture("health", 390, "dark"), { text: "I could not see the page." }]);
    const { d } = await deps(llm, LEAKY_PNG);
    const r = await chatTurn(d, "cs_2", "Does the Health page match?");
    expect(r.ok).toBe(true);
    expect(r.images_withheld).toEqual(["page-health-390-dark.png"]);
    expect(llm.seen.flatMap(imagesOf)).toEqual([]);
    const tool = llm.seen[1]!.messages.find((m) => m.role === "tool")!;
    expect(tool.content).toContain("withheld");
    expect(tool.content).not.toContain(SECRET);
  });

  it("keeps no trajectory for a stopped turn that sent a picture; one that sent none keeps it", async () => {
    const big = { input_tokens: CHAT_TURN_TOKEN_BUDGET / 4, output_tokens: 0, cost_usd: 0.01 };
    const pictured = scripted([], () => ({ ...capture(), usage: big }));
    const a = await deps(pictured);
    const r = await chatTurn(a.d, "cs_3", "Compare the Tasks page.");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toBe("too_many_steps");
    expect(!r.ok && r.trajectory).toBeUndefined();
    expect(await a.store.listChatMessages("cs_3")).toEqual([]);
    // The same stopped turn without a picture (pages.capture refused) keeps its trajectory, as before.
    const refused = scripted([], () => ({ ...capture("nowhere"), usage: big }));
    const b = await deps(refused);
    const refusing: FeatureCaller = async () => ({ status: 400, value: { error: "page must be one of tasks." } });
    const r2 = await chatTurn({ ...b.d, broker: new ChatToolBroker(toolsOf(refusing)) }, "cs_4", "Compare the nowhere page.");
    expect(!r2.ok && r2.trajectory).toBeDefined();
  });

  it("call_feature refuses pages.capture and names page_capture; the OpenAPI document lists pages.capture", async () => {
    const tools = toolsOf(async () => ({ status: 200, value: { png: PAGE_PNG } }));
    const callFeature = tools.find((t) => t.name === "call_feature")!;
    const r = await callFeature.call({ id: "pages.capture", input: { page: "tasks", width: 1280, theme: "light" } });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.message).toContain("page_capture");
    expect(tools.map((t) => t.name)).toContain(PAGE_CAPTURE);
    const openapi = JSON.parse(readFileSync("docs/api/openapi.json", "utf8")) as { paths: Record<string, Record<string, { operationId?: string }>> };
    expect(openapi.paths["/api/v1/pages/capture"]?.get).toBeDefined();
    expect(JSON.stringify(openapi.paths["/api/v1/pages/capture"])).toContain("pages.capture");
  });
});
