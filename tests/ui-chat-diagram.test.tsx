// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";

// mermaid needs a browser's text measuring, so a fake draws here: it keeps what it was given and refuses "broken".
const fake = vi.hoisted(() => ({ settings: [] as Record<string, unknown>[], drawn: [] as string[] }));
vi.mock("mermaid", () => ({
  default: {
    initialize: (s: Record<string, unknown>) => fake.settings.push(s),
    render: async (_id: string, text: string) => {
      fake.drawn.push(text);
      if (text.includes("broken")) throw new Error("Parse error on line 2");
      return { svg: `<svg viewBox="0 0 300 100"><text>${fake.drawn.length}</text></svg>` };
    },
  },
}));

// tsconfig.test.json checks this file without JSX: the modules load by specifiers the node check skips.
const PARTS = "../web/src/views/chat-parts.js";
const LIB = "../web/src/lib/diagram.js";
const MD = "../web/src/components/ui/markdown.js";
const { ChatReply } = (await import(/* @vite-ignore */ PARTS)) as { ChatReply: FunctionComponent<{ text: string; streaming?: boolean }> };
const { Markdown } = (await import(/* @vite-ignore */ MD)) as { Markdown: FunctionComponent<{ text: string }> };
const { cleanDiagram, DIAGRAM_LIMITS } = (await import(/* @vite-ignore */ LIB)) as { cleanDiagram: (code: string) => string; DIAGRAM_LIMITS: { statements: number } };

const block = (code: string) => `Here it is:\n\n\`\`\`mermaid\n${code}\n\`\`\`\n\nAnything else?`;
const FLOW = "flowchart LR\n  A[Plan] --> B[Build]";
let urls: { live: Set<string>; made: number };

beforeEach(() => {
  fake.settings = [];
  fake.drawn = [];
  urls = { live: new Set(), made: 0 };
  URL.createObjectURL = () => {
    const url = `blob:test/${++urls.made}`;
    urls.live.add(url);
    return url;
  };
  URL.revokeObjectURL = (url) => void urls.live.delete(url);
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
});
afterEach(() => {
  cleanup();
  document.documentElement.className = "";
  delete document.documentElement.dataset.theme;
});

const code = () => document.querySelector("pre")?.textContent;

describe("a mermaid block in a chat reply", () => {
  it("is drawn as a picture with alt text, its code behind Show code and a Download PNG button", async () => {
    render(createElement(ChatReply, { text: block(`---\ntitle: From plan to build\n---\n${FLOW}`) }));
    expect(code()).toContain("A[Plan]"); // readable until the picture is there
    const picture = await screen.findByRole("img", { name: "Diagram: From plan to build" });
    expect(picture.getAttribute("src")).toMatch(/^blob:/);
    expect(code()).toBeUndefined();
    expect(screen.getByRole("button", { name: "Download PNG" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show code" }));
    expect(code()).toContain("A[Plan] --> B[Build]");
    expect(screen.getByText("Anything else?")).toBeTruthy();
  });

  it("opens large on a click", async () => {
    render(createElement(ChatReply, { text: block(FLOW) }));
    fireEvent.click(await screen.findByRole("button", { name: /^Diagram/ }));
    expect(document.querySelector("dialog img")?.getAttribute("src")).toBe(document.querySelector("[data-diagram] img")!.getAttribute("src"));
  });

  it("stays code while the reply streams", async () => {
    render(createElement(ChatReply, { text: block(FLOW), streaming: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(code()).toContain("A[Plan]");
    expect(fake.drawn).toEqual([]);
  });

  it("stays code with one plain line when its text has an error, and the next diagram is still drawn", async () => {
    render(createElement(ChatReply, { text: `${block("flowchart LR\n  broken")}\n\n${block(FLOW)}` }));
    expect(await screen.findByText(/This diagram’s code has an error/)).toBeTruthy();
    expect(code()).toContain("broken");
    expect(await screen.findByRole("img")).toBeTruthy();
    expect(screen.queryByText(/Parse error/)).toBeNull();
  });

  it("stays code when it is too big, without drawing it", async () => {
    const rows = Array.from({ length: DIAGRAM_LIMITS.statements + 1 }, (_, i) => `A${i}`);
    for (const huge of [rows.join("\n"), rows.join(";"), rows.join(" & ")]) {
      render(createElement(ChatReply, { text: block(`flowchart LR\n${huge}`) }));
      expect(await screen.findByText(/too big to draw/)).toBeTruthy();
      cleanup();
    }
    expect(fake.drawn).toEqual([]);
  });

  it("is drawn again when the theme changes, and its old picture is freed", async () => {
    const { unmount } = render(createElement(ChatReply, { text: block(FLOW) }));
    const first = (await screen.findByRole("img")).getAttribute("src");
    document.documentElement.classList.add("dark");
    await waitFor(() => expect(screen.getByRole("img").getAttribute("src")).not.toBe(first));
    expect(fake.settings.map((s) => s.darkMode)).toEqual([false, true]);
    document.documentElement.dataset.theme = "nord";
    await waitFor(() => expect(fake.drawn).toHaveLength(3));
    await waitFor(() => expect(urls.made).toBe(3));
    expect(urls.live.size).toBe(1);
    unmount();
    expect(urls.live.size).toBe(0);
  });

  it("stays a code block outside the chat", async () => {
    render(createElement(Markdown, { text: block(FLOW) }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(code()).toContain("A[Plan]");
    expect(fake.drawn).toEqual([]);
  });
});

describe("what mermaid is given", () => {
  it("is strict settings, with no HTML labels and limits", async () => {
    render(createElement(ChatReply, { text: block(`%%{init: {"securityLevel": "loose"}}%%\n${FLOW}`) }));
    await screen.findByRole("img");
    expect(fake.settings[0]).toMatchObject({ securityLevel: "strict", startOnLoad: false, htmlLabels: false, flowchart: { htmlLabels: false }, suppressErrorRendering: true });
    expect(fake.settings[0]!.maxEdges).toBeLessThanOrEqual(500);
    expect(fake.drawn).toEqual([FLOW]);
  });

  it("has no directive or front matter settings, however they are nested or left open", () => {
    for (const text of [
      `%%{init: {"theme": "forest"}}%%\n${FLOW}`,
      `%%{\n  init: {"securityLevel": "loose"}\n}%%\n${FLOW}`,
      `---\nconfig:\n  securityLevel: loose\n---\n${FLOW}`,
      `---\na: 1\n---\n---\nconfig:\n  securityLevel: loose\n---\n${FLOW}`,
      `%%{init: {}}%%\n---\nconfig:\n  theme: forest\n---\n${FLOW}`,
    ]) expect(cleanDiagram(text)).toBe(FLOW);
    expect(cleanDiagram(`${FLOW}\n%%{init: {"theme": "forest"`)).toBe(FLOW);
    expect(cleanDiagram(`%%%%{x}%%{init: {"theme": "forest"}}%%\n${FLOW}`)).not.toContain("%%{");
    expect(cleanDiagram(`---\ntitle: "A: b"\nconfig:\n  theme: forest\n---\n${FLOW}`)).toBe(`---\ntitle: "A: b"\n---\n${FLOW}`);
  });

  it("has no HTML but line breaks, and no colours, links or maths of a flowchart's own", () => {
    expect(cleanDiagram('flowchart LR\n A["<b>One</b><br/>two"] --> B["<img src=x onerror=alert(1)>"]')).toBe('flowchart LR\n A["One<br/>two"] --> B["#lt;img src=x onerror=alert(1)>"]');
    expect(cleanDiagram(`${FLOW}\n  style A fill:#f9f\n  classDef hot fill:#f00\n  linkStyle 0 stroke:red\n  click A "https://example.com"`).trim()).toBe(FLOW);
    expect(cleanDiagram('flowchart LR\n A["$$x$$"]')).not.toContain("$$");
    const kept = "classDiagram\n class Shape {\n  <<interface>>\n  style String\n }\n Shape <|-- Circle";
    expect(cleanDiagram(kept)).toBe(kept);
  });
});

describe("the chat model", () => {
  it("is told that a mermaid block is drawn as a picture, so it draws one and sends nobody elsewhere", () => {
    expect(CHAT_SYSTEM).toMatch(/```mermaid code block as a picture/);
    expect(CHAT_SYSTEM).toMatch(/never send the owner to another site/);
  });
});
