// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const MODULE = "../web/src/views/chat-decision.js";
const { ModeBadge } = (await import(/* @vite-ignore */ MODULE)) as { ModeBadge: FunctionComponent };

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the chat's mode badge", () => {
  const MODES: [string, string][] = [
    ["ask_all", "Never: I confirm every change"],
    ["ask_irreversible", "Only things that can be undone"],
    ["full", "Everything"],
  ];
  for (const [mode, value] of MODES) {
    it(`says ${mode} in words, with a hint and a link to Settings`, async () => {
      vi.stubGlobal("fetch", vi.fn(async () => json({ mode })));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(createElement(QueryClientProvider, { client }, createElement(ModeBadge)));
      await waitFor(() => expect(document.querySelector("[data-chat-mode]")).not.toBeNull());
      const label = screen.getByText("Changes without asking");
      expect(label.className).not.toContain("sr-only");
      expect(screen.getByText(value)).toBeTruthy();
      fireEvent.mouseEnter(screen.getByText(value));
      const hint = screen.getByRole("tooltip").textContent ?? "";
      expect(hint).toBe("A change is adding a task, building a change or importing a plugin. Change this in Settings, under Safety and approvals.");
      expect(hint).not.toMatch(/permission_mode|ask_all|ask_irreversible/);
      const link = screen.getByRole("link", { name: "Change in Settings" });
      expect(link.textContent).not.toMatch(/permission_mode|ask_all/);
      expect(link.getAttribute("href")).toBe("/app/settings");
    });
  }
});
