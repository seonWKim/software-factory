/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

/** Clipboard setup shared by the copy tests: call once at the top of a test file, then use `written`, `withClipboard`, `click` and `live`. */
export const clipboard = { written: [] as string[] };

export const withClipboard = () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (v: string) => void clipboard.written.push(v) } });
};

export const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
};

export const live = () => document.querySelector("[aria-live=polite]") as HTMLElement;

export const useClipboardLifecycle = () => {
  beforeEach(() => {
    clipboard.written = [];
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, "clipboard");
  });
};
