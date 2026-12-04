// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { act, fireEvent, render, screen } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { describe, expect, it } from "vitest";
import { clipboard, useClipboardLifecycle, withClipboard } from "./helpers/ui-copy-clipboard.js";

// tsconfig.test.json checks this file without JSX: the component loads by a specifier the node check skips.
const MD_MODULE = "../web/src/components/ui/markdown.js";
const { Markdown } = (await import(/* @vite-ignore */ MD_MODULE)) as { Markdown: FunctionComponent<{ text: string }> };

useClipboardLifecycle();

describe("Markdown code blocks", () => {
  it("has a Copy button under each fenced block that writes the code without its fence lines", async () => {
    withClipboard();
    render(createElement(Markdown, { text: "Run:\n\n```sh\nnpm test\nnpm run lint\n```\n\nthen\n\n```\nsecond\n```" }));
    const buttons = screen.getAllByRole("button", { name: "Copy code" });
    expect(buttons).toHaveLength(2);
    const pre = document.querySelector("pre") as HTMLElement;
    expect(pre.nextElementSibling?.contains(buttons[0]!)).toBe(true);
    await act(async () => {
      fireEvent.click(buttons[0]!);
    });
    expect(clipboard.written).toEqual(["npm test\nnpm run lint"]);
  });
});
