// The chat's write tools as one list (design 04-chat-agent): order, offers, phases and reply lines of CHAT_WRITE_TOOLS.

import { describe, expect, it } from "vitest";
import { readFeatureMap } from "../src/api/feature-map.js";
import { buildRegistry } from "../src/api/registry.js";
import { ChatToolBroker, featureMapTools, type ChatWriteTool } from "../src/core/chat-agent-tools.js";
import { addedLine, CHAT_WRITE_TOOLS, makeWriteTools, openLines, refusedLines, type WriteToolContext } from "../src/core/chat-write-tools.js";
import { toolPhase } from "../src/core/chat-tool-call.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { newStore } from "./helpers/store.js";

const ORDER = ["add_task", "plugins_import", "suggestion_answer", "computer_goal", "appearance_set", "call_write", "build_now", "build_change", "revise_build"];
const ADDING = ["add_task", "build_change", "revise_build"];

async function context(over: Partial<WriteToolContext["d"]> = {}): Promise<WriteToolContext> {
  const clock = new FakeClock("2026-12-14T09:00:00.000Z");
  const { store } = await newStore(clock);
  const d = { store, broker: new ChatToolBroker(featureMapTools((p) => readFeatureMap(buildRegistry([]), p))), scanner: new PatternEgressScanner(async () => []), clock, ...over } as unknown as WriteToolContext["d"];
  return { d, turn_id: "t1", session_id: "s1", before: [], turn: [{ seq: 1, role: "user", content: "hi" }], made: () => 0, resumed: null };
}

const names = (made: Awaited<ReturnType<typeof makeWriteTools>>) => made.flatMap((m) => (m.tool ? [m.tool.descriptor.name] : []));

describe("CHAT_WRITE_TOOLS", () => {
  it("offers the full store's tools in order, a bare store's none, and each plugin dep adds its tool", async () => {
    const c = await context();
    const all = names(await makeWriteTools(c));
    expect(ORDER.filter((n) => all.includes(n))).toEqual(all.filter((n) => ORDER.includes(n)));
    expect(all).toContain("add_task");
    expect(all).toContain("computer_goal");
    expect(all).not.toContain("call_write");
    expect(all).not.toContain("build_change");

    const withWrites = await context({ writes: { owner: "local:owner", call: async () => ({ ok: true }) } as never, project: async () => "p" });
    const names2 = names(await makeWriteTools(withWrites));
    for (const n of ["call_write", "build_now", "build_change"]) expect(names2).toContain(n);
    expect(names2.indexOf("call_write")).toBeLessThan(names2.indexOf("build_now"));
    expect(names2.indexOf("build_now")).toBeLessThan(names2.indexOf("build_change"));

    const bare = await context({ store: { listChatMessages: async () => [], appendChatMessages: async () => true, recordChatSpend: async () => undefined } as never });
    expect(names(await makeWriteTools(bare))).toEqual([]);
  });

  it("gives adding_task to add_task, build_change and revise_build, and reading to the rest", async () => {
    const c = await context({ writes: { owner: "local:owner", call: async () => ({ ok: true }) } as never, project: async () => "p" });
    const made = await makeWriteTools(c);
    const listed = made.flatMap((m) => (m.tool ? [m] : []));
    expect(listed.length).toBeGreaterThan(0);
    for (const { entry, tool } of listed) {
      const name = tool!.descriptor.name;
      expect(entry.phase, name).toBe(ADDING.includes(name) ? "adding_task" : "reading");
      expect(toolPhase({ id: "x", name, arguments: "{}" }, new Set(), listed.map((m) => ({ tool: m.tool!, phase: m.entry.phase })))).toBe(entry.phase);
    }
    expect(toolPhase({ id: "x", name: "nope", arguments: "{}" }, new Set(["context_read"]), [])).toBeNull();
    expect(toolPhase({ id: "x", name: "context_read", arguments: "{}" }, new Set(["context_read"]), [])).toBe("reading");
    expect(CHAT_WRITE_TOOLS.length).toBeGreaterThanOrEqual(ORDER.length);
  });

  it("picks the reply line by priority: revise, build, add_task, then the resumed item", () => {
    const fake = (n: string): ChatWriteTool => ({ descriptor: { name: n } as never, call: async () => ({ ok: true, content: null }) });
    const add = { ...fake("add_task"), added: () => ({ id: "tk_1", title: "a" }) };
    const change = { ...fake("build_change"), built: () => ({ id: "wi_1", title: "b" }) };
    const revise = { ...fake("revise_build"), revised: () => ({ id: "wi_0", title: "r", revised: "held" as const }) };
    const entries = CHAT_WRITE_TOOLS.filter((e) => e.added);
    expect(entries.length).toBeGreaterThanOrEqual(3);
    const [eAdd, eChange, eRevise] = entries as [(typeof entries)[number], (typeof entries)[number], (typeof entries)[number]];
    const made = (parts: [ChatWriteTool | null, ChatWriteTool | null, ChatWriteTool | null]) => [{ entry: eAdd, tool: parts[0] }, { entry: eChange, tool: parts[1] }, { entry: eRevise, tool: parts[2] }];
    expect(addedLine(made([add, change, revise]), null)?.id).toBe("wi_0");
    expect(addedLine(made([add, change, null]), null)).toMatchObject({ id: "wi_1", built: true });
    expect(addedLine(made([add, null, null]), null)?.id).toBe("tk_1");
    expect(addedLine(made([null, null, null]), { id: "tk_9", title: "z" })?.id).toBe("tk_9");
    // A resumed turn's built item outranks add_task's.
    expect(addedLine(made([add, null, null]), { id: "wi_8", title: "y", built: true })?.id).toBe("wi_8");
    expect(refusedLines(made([add, change, revise]))).toEqual([]);
  });

  it("adds call_write's refusals and add_task's open work, only from offered tools", () => {
    const fake = (n: string): ChatWriteTool => ({ descriptor: { name: n } as never, call: async () => ({ ok: true, content: null }) });
    const eCall = CHAT_WRITE_TOOLS.find((e) => e.refused)!;
    const eAdd = CHAT_WRITE_TOOLS.find((e) => e.open)!;
    const call = { ...fake("call_write"), refused: () => ["Refused: x."] };
    const open = [{ kind: "task" as const, id: "tk_2", title: "o", stage: "task" }];
    const add = { ...fake("add_task"), added: () => null, open: () => open };
    expect(refusedLines([{ entry: eCall, tool: call }])).toEqual(["Refused: x."]);
    expect(refusedLines([{ entry: eCall, tool: null }])).toEqual([]);
    expect(openLines([{ entry: eAdd, tool: add }])).toEqual(open);
    expect(openLines([{ entry: eAdd, tool: null }])).toEqual([]);
  });
});
