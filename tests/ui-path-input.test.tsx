// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type FunctionComponent, createElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PATH_INPUT = "../web/src/components/ui/path-input.js";
const { PathInput } = (await import(/* @vite-ignore */ PATH_INPUT)) as { PathInput: FunctionComponent<Record<string, unknown>> };

// PathInput (design-system/components.md): the capability system.choose-path is a faked fetch; nothing is called live.

let calls: Record<string, unknown>[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: { cancelled: true } };

beforeEach(() => {
  calls = [];
  reply = { status: 200, body: { cancelled: true } };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe("/api/v1/system/choose-path");
    calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Harness({ initial = "" }: { initial?: string }) {
  const [value, setValue] = useState(initial);
  return createElement(PathInput, { token: "t", "aria-label": "Folder", value, onValueChange: setValue });
}
const field = () => screen.getByLabelText("Folder") as HTMLInputElement;
const button = () => screen.queryByRole("button", { name: "Choose folder…" });

describe("PathInput", () => {
  it("calls nothing on load; the button and a click on an empty field open the picker, and a path fills the field", async () => {
    render(createElement(Harness, {}));
    await act(async () => {});
    expect(calls).toHaveLength(0);
    reply = { status: 200, body: { path: "/Users/o/a" } };
    fireEvent.click(button()!);
    await waitFor(() => expect(field().value).toBe("/Users/o/a"));
    expect(calls).toEqual([{ kind: "folder" }]);
    cleanup();
    calls = [];
    render(createElement(Harness, {}));
    reply = { status: 200, body: { path: "/Users/o/b" } };
    fireEvent.click(field());
    await waitFor(() => expect(field().value).toBe("/Users/o/b"));
    expect(calls).toHaveLength(1);
  });

  it("a cancel, a 409 and a refused call leave the field unchanged", async () => {
    render(createElement(Harness, { initial: "~/typed" }));
    for (const r of [{ status: 200, body: { cancelled: true } }, { status: 409, body: { error: "open" } }, { status: 500, body: {} }]) {
      reply = r;
      const before = calls.length;
      fireEvent.click(button()!);
      await waitFor(() => expect(calls).toHaveLength(before + 1));
      await act(async () => {});
      expect(field().value).toBe("~/typed");
      expect(button()).not.toBeNull();
    }
  });

  it("a click on a filled field only types into it", async () => {
    render(createElement(Harness, { initial: "/home/o/kb" }));
    fireEvent.click(field());
    fireEvent.change(field(), { target: { value: "/home/o/kb2" } });
    await act(async () => {});
    expect(calls).toHaveLength(0);
    expect(field().value).toBe("/home/o/kb2");
  });

  it("sends start only for an absolute value", async () => {
    render(createElement(Harness, { initial: "/home/o/kb" }));
    fireEvent.click(button()!);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ kind: "folder", start: "/home/o/kb" });
    fireEvent.change(field(), { target: { value: "~/kb" } });
    fireEvent.click(button()!);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ kind: "folder" });
  });

  it("hides the button when the capability answers unsupported, and the field stays typed", async () => {
    render(createElement(Harness, {}));
    reply = { status: 200, body: { unsupported: true } };
    fireEvent.click(button()!);
    await waitFor(() => expect(button()).toBeNull());
    fireEvent.change(field(), { target: { value: "/x" } });
    expect(field().value).toBe("/x");
    fireEvent.click(field());
    expect(calls).toHaveLength(1);
  });
});
