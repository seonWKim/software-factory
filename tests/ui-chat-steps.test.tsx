// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SLOW, field, page, sendButton } from "./ui-chat-fake.js";

// The components are .tsx files the tests' type check does not compile: loaded by a variable path, typed here.
interface AgentStepRow { id: string; label: string; state: "running" | "done" | "failed"; ms: number; error?: string }
const STEPS_MODULE = "../web/src/components/ui/agent-steps.js";
const BUTTON_MODULE = "../web/src/components/ui/button.js";
const { AgentSteps } = (await import(/* @vite-ignore */ STEPS_MODULE)) as { AgentSteps: FunctionComponent<{ steps: readonly AgentStepRow[] }> };
const { buttonClass } = (await import(/* @vite-ignore */ BUTTON_MODULE)) as { buttonClass: (o: { variant?: string; size?: string; flush?: boolean }) => string };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const step = (n: number, over: Partial<AgentStepRow> = {}): AgentStepRow => ({ id: `c${n}`, label: `Step ${n}`, state: "done", ms: 800, ...over });

describe("AgentSteps", () => {
  it("draws one row per step in order, with its label and a compact time", () => {
    render(createElement(AgentSteps, { steps: [step(1), step(2, { ms: 12_340 })] }));
    const rows = [...document.querySelectorAll("li[data-step]")];
    expect(rows.map((r) => r.textContent)).toEqual(["Step 10.8s", "Step 212.3s"]);
  });

  it("a running step shows a spinner and no time", () => {
    render(createElement(AgentSteps, { steps: [step(1, { state: "running", ms: 0 })] }));
    expect(screen.getByRole("status", { name: "Running" })).toBeTruthy();
    expect(document.querySelector("[data-step-time]")).toBeNull();
  });

  it("folds the steps after the third behind a flush ghost Button, and the Button shows them", () => {
    render(createElement(AgentSteps, { steps: [1, 2, 3, 4, 5].map((n) => step(n)) }));
    expect(document.querySelectorAll("li[data-step]")).toHaveLength(3);
    const more = screen.getByRole("button", { name: "Show 2 more steps" });
    // The ghost variant, flush: the Button's own classes, not a copy of them.
    for (const c of buttonClass({ variant: "ghost", size: "sm", flush: true }).split(" ")) expect(more.classList.contains(c), c).toBe(true);
    fireEvent.click(more);
    expect(document.querySelectorAll("li[data-step]")).toHaveLength(5);
    expect(screen.queryByRole("button", { name: /more step/ })).toBeNull();
  });

  it("three steps or fewer fold nothing; one hidden step reads in the singular", () => {
    const { unmount } = render(createElement(AgentSteps, { steps: [1, 2, 3].map((n) => step(n)) }));
    expect(screen.queryByRole("button")).toBeNull();
    unmount();
    render(createElement(AgentSteps, { steps: [1, 2, 3, 4].map((n) => step(n)) }));
    expect(screen.getByRole("button", { name: "Show 1 more step" })).toBeTruthy();
  });

  it("a failed step reads in words and keeps its raw error under Details", () => {
    render(createElement(AgentSteps, { steps: [step(1, { state: "failed", label: "Reading Settings failed", error: "403 forbidden: settings.list" })] }));
    const row = document.querySelector("li[data-step=failed]") as HTMLElement;
    expect(within(row).getByText("Reading Settings failed")).toBeTruthy();
    const details = within(row).getByText("Details");
    expect(details.closest("details")?.textContent).toContain("403 forbidden: settings.list");
    // The error is only under Details, never in the label's own line.
    expect(row.querySelector("p")!.textContent).toBe("Reading Settings failed");
  });
});

describe("the Chat page's steps and Working bar", () => {
  /** A chat.send answering ndjson that stays open: `push` writes one event. */
  const open = () => {
    const base = fetch;
    let push: (line: object) => void = () => {};
    let close: () => void = () => {};
    let stopped = false;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (!String(url).includes("/api/v1/chat/send")) return base(url, init);
      init?.signal?.addEventListener("abort", () => (stopped = true));
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({ start: (c) => void ((push = (line) => c.enqueue(enc.encode(`${JSON.stringify(line)}\n`))), (close = () => c.close())) });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson" } }));
    }));
    return { push: (line: object) => push(line), close: () => close(), stopped: () => stopped };
  };
  const send = async () => {
    page();
    fireEvent.change(await field(), { target: { value: "Hi" } });
    await waitFor(() => expect(sendButton().disabled).toBe(false), SLOW);
    fireEvent.click(sendButton());
  };

  it("shows two step rows in order above the reply, names the current step in the Working bar, and Stop there stops the turn", async () => {
    const stream = open();
    await send();
    const stop = await screen.findByRole("button", { name: "Stop" }, SLOW);
    const bar = stop.closest("[data-working]") as HTMLElement;
    expect(within(bar).getByText("Working…")).toBeTruthy();
    stream.push({ type: "step", id: "c1", label: "Reading Settings", state: "running", ms: 0 });
    await screen.findByText("Reading Settings", { selector: "li p" }, SLOW);
    await waitFor(() => expect(bar.querySelector("[data-working-step]")!.textContent).toBe("Reading Settings"));
    stream.push({ type: "step", id: "c1", label: "Read Settings", state: "done", ms: 800 });
    stream.push({ type: "step", id: "c2", label: "Read 12 work items", state: "done", ms: 1200 });
    stream.push({ type: "text", text: "Here you go." });
    await screen.findByText("Here you go.", {}, SLOW);
    const rows = [...document.querySelectorAll("li[data-step]")];
    expect(rows.map((r) => r.textContent)).toEqual(["Read Settings0.8s", "Read 12 work items1.2s"]);
    // The rows come before the reply text, and the bar names the last step.
    expect(rows[1]!.compareDocumentPosition(screen.getByText("Here you go."))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(bar.querySelector("[data-working-step]")!.textContent).toBe("Read 12 work items");
    // Stop is one Button, in the bar.
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
    fireEvent.click(stop);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull(), SLOW);
    expect(stream.stopped()).toBe(true);
    expect(screen.getByText("Here you go.")).toBeTruthy();
  });

  it("the answer's steps stay under the reply once the turn is done", async () => {
    const stream = open();
    await send();
    await screen.findByRole("button", { name: "Stop" }, SLOW);
    const steps = [{ id: "c1", label: "Added a task", state: "done", ms: 500 }];
    stream.push({ type: "step", id: "c1", label: "Adding a task", state: "running", ms: 0 });
    stream.push({ type: "text", text: "Done." });
    stream.push({ type: "done", answer: { turn_id: "ct_s", session_id: "cs_s", outcome: "answered", reply: "Done.", steps } });
    stream.close();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull(), SLOW);
    expect([...document.querySelectorAll("li[data-step]")].map((r) => r.textContent)).toEqual(["Added a task0.5s"]);
  });
});
