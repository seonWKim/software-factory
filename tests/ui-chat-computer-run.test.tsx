// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A confirmed desktop goal's progress in the chat (web/src/views/chat-computer-run.tsx; owner feedback 2026-12-05):
// computer.progress polled every RUN_POLL_MS while the run has not ended, each step a line appended as it happens, the
// latest screenshot a thumbnail, an end line, and no poll once it ended.
const MODULE = "../web/src/views/chat-computer-run.js";
const { DesktopRunProgress, RUN_POLL_MS } = (await import(/* @vite-ignore */ MODULE)) as { DesktopRunProgress: FunctionComponent<{ held_id: string }>; RUN_POLL_MS: number };

const HELD = "hw_0123456789abcdef0123456789abcdef";
const AT = "2026-12-05T06:01:40.000Z";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const step = (n: number, words: string) => ({ step: n, at: AT, words, screenshot: true });

/** What computer.progress answers, one per read; the last repeats. */
let answers: unknown[];
let progressReads: number;
let shots: string[];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  progressReads = 0;
  shots = [];
  URL.createObjectURL = () => "blob:shot";
  URL.revokeObjectURL = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const u = new URL(url, "http://127.0.0.1");
    if (u.pathname === "/api/v1/computer/progress") return json(200, answers[Math.min(progressReads++, answers.length - 1)]);
    if (u.pathname === "/api/v1/computer/screenshot") {
      shots.push(u.searchParams.get("step") ?? "end");
      return json(200, { image: "iVBORw0KGgo=", width: 2, height: 2 });
    }
    return json(404, { error: "Not found." });
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show = () => render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(DesktopRunProgress, { held_id: HELD })));
const tick = () => act(() => vi.advanceTimersByTimeAsync(RUN_POLL_MS));
const lines = () => screen.queryAllByRole("listitem").map((li) => li.querySelector("[data-raw]")?.textContent);

describe("a desktop run's progress under its held write", () => {
  it("polls every 2 seconds, appends each step as it happens, shows the latest screenshot and the end line, then stops polling", async () => {
    answers = [
      { status: "waiting", steps: [], result: null, end_screenshot: false },
      { status: "running", steps: [step(1, "Clicked the Load unpacked button")], result: null, end_screenshot: false },
      { status: "running", steps: [step(1, "Clicked the Load unpacked button"), step(2, "Typed \"chrome://extensions\" into the address bar")], result: null, end_screenshot: false },
      { status: "done", steps: [step(1, "Clicked the Load unpacked button"), step(2, "Typed \"chrome://extensions\" into the address bar")], result: "The extension is loaded.", end_screenshot: true },
    ];
    expect(RUN_POLL_MS).toBe(2000);
    show();
    expect(await screen.findByText("Waiting to start…")).toBeTruthy();
    await tick();
    expect(await screen.findByText("Clicked the Load unpacked button")).toBeTruthy();
    expect(screen.getByText("Working…")).toBeTruthy();
    await tick();
    await screen.findByText("Typed \"chrome://extensions\" into the address bar");
    expect(lines()).toEqual(["Clicked the Load unpacked button", "Typed \"chrome://extensions\" into the address bar"]);
    expect(screen.getByRole("button", { name: "Open the latest screenshot larger" })).toBeTruthy();
    await tick();
    expect(await screen.findByText("Done: The extension is loaded.")).toBeTruthy();
    expect(screen.queryByText("Working…")).toBeNull();
    expect(shots).toContain("2");
    expect(shots.at(-1)).toBe("end");
    const reads = progressReads;
    await tick();
    await tick();
    expect(progressReads).toBe(reads);
    expect(document.body.textContent).not.toContain("hw_");
  });

  it("a stopped run ends with a Stopped line and no more polls", async () => {
    answers = [{ status: "failed", steps: [step(1, "Took a screenshot")], result: "Step 26: the step cap of 25 steps was reached.", end_screenshot: false }];
    show();
    expect(await screen.findByText("Stopped: Step 26: the step cap of 25 steps was reached.")).toBeTruthy();
    await tick();
    await tick();
    expect(progressReads).toBe(1);
  });

  it("opens the screenshot larger on click", async () => {
    answers = [{ status: "running", steps: [step(1, "Took a screenshot")], result: null, end_screenshot: false }];
    show();
    const open = await screen.findByRole("button", { name: "Open the latest screenshot larger" });
    act(() => open.click());
    expect((await screen.findByRole("dialog")).querySelector("img")?.getAttribute("src")).toBe("blob:shot");
  });
});
