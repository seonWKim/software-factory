// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { act, render, screen } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { clipboard, click, live, useClipboardLifecycle, withClipboard } from "./helpers/ui-copy-clipboard.js";

// tsconfig.test.json checks this file without JSX: the component loads by a specifier the node check skips.
const COPY_MODULE = "../web/src/components/ui/copy.js";
const { CopyIcon } = (await import(/* @vite-ignore */ COPY_MODULE)) as { CopyIcon: FunctionComponent<{ value: string; what: string }> };

useClipboardLifecycle();

describe("CopyIcon", () => {
  it("is a ghost icon Button that writes the value, then says Copied for 1.5 s in an aria-live element", async () => {
    withClipboard();
    render(createElement(CopyIcon, { value: "hello", what: "reply" }));
    const button = screen.getByRole("button", { name: "Copy reply" });
    expect(button.className).toContain("size-8");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(live().textContent).toBe("");
    await click("Copy reply");
    expect(clipboard.written).toEqual(["hello"]);
    expect(live().textContent).toBe("Copied");
    await act(async () => void vi.advanceTimersByTime(1500));
    expect(live().textContent).toBe("");
  });

  it("shows nothing with no clipboard", async () => {
    render(createElement(CopyIcon, { value: "hello", what: "reply" }));
    await click("Copy reply");
    expect(live().textContent).toBe("");
  });
});
