// @vitest-environment jsdom
// @ts-nocheck -- tsconfig.test.json has no DOM or JSX; like the other ui tests this file typechecks under the web config.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../web/src/App.js";
import type { StorageRange } from "../src/interfaces/shared-storage.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { transcript } from "../src/ui/transcript.js";

// The app's transcript view (design §9, issue #303): the item page's Runs section links a stored transcript; the
// view shows the outcome first, then the steps in order, collapses long assistant text and tool results, marks
// errors, jumps to the last 20 steps of a failed run and filters by step type. Pages come from the real
// transcript module over the fixtures, so a withheld step is exactly what the API sends.

const AT = "2026-11-07T00:00:00.000Z";
const SECRET = `ghp_${"Ab3".repeat(12)}`;
const FIXTURES = join(import.meta.dirname, "fixtures", "transcripts");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8").replaceAll("@@PLANTED_SECRET@@", SECRET);

const ITEM = "wi_1";
const FAILED = "run_failed";
const LEAKY = "run_leaky";
const PLAIN = "run_plain";
const overview = { as_of: AT, stages: {}, needs_you: 0, running: 0, queued: 0, last_24h: { succeeded: 0, failed: 0, tokens: 0 } };

function run(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id, kind: "implement", status, attempt: 2, started_at: AT, finished_at: "2026-11-07T00:03:00.000Z", created_at: AT, tokens: 1500,
    error: status === "failed" ? { code: "checks_failed", detail: "npm test failed" } : null, attempts: [{ attempt: 1, worker_id: "host:9:9" }, { attempt: 2, worker_id: "host:1:0" }], ...extra,
  };
}
const detail = {
  as_of: AT,
  item: { id: ITEM, source: { type: "github", id: "o/r#1", link: "https://github.com/o/r/issues/1" }, title: "Port", stage: "RUNNING", close_reason: null, blocked_on: "none", blocked_reason: null, tier: 1, loop_count: 0, restart_count: 0, token_cost: 0, change_ref: null, change_url: null, version: 1, created_at: AT, updated_at: AT },
  timeline: [],
  runs: [run(FAILED, "failed"), run(LEAKY, "succeeded"), run(PLAIN, "succeeded"), run("run_none", "succeeded")],
  transcripts: { [FAILED]: [""], [LEAKY]: [""], [PLAIN]: [""] },
};

/** Big transcript: 200 Bash calls then an Edit, so a filtered page has to read on. */
const files: Record<string, string> = {
  [FAILED]: fixture("failed-run.jsonl"),
  [LEAKY]: fixture("planted-secret.jsonl"),
  [PLAIN]: fixture("plain.txt"),
};
const enc = new TextEncoder();
const storage = {
  ranges: [] as { key: string; start: number; end: number }[],
  async put() {},
  async get() {
    throw new Error("no whole-file read");
  },
  async list(prefix: string) {
    return Object.keys(files).map((r) => `transcripts/${ITEM}/${r}.json`).filter((k) => k.startsWith(prefix));
  },
  async delete() {},
  async getRange(key: string, start: number, end: number): Promise<StorageRange | null> {
    const r = /\/([^/]+)\.json$/.exec(key)?.[1];
    const text = r ? files[r] : undefined;
    if (text === undefined) return null;
    storage.ranges.push({ key, start, end });
    const all = enc.encode(text);
    return { bytes: all.subarray(Math.min(start, all.length), Math.min(end, all.length)), size: all.length };
  },
};
const runs = new Map(detail.runs.map((r) => [r.id, r]));
let transcriptWorker = "host:1:0";
const fakeStore = {
  async listRuns() {
    return detail.runs.map((r) => ({
      id: r.id, work_item_id: ITEM, kind: r.kind, status: r.status, attempt: r.attempt, started_at: r.started_at, finished_at: r.finished_at, lease: null,
      outcome: r.status === "failed" ? { status: "failed", error_code: "checks_failed", detail: "npm test failed", infra: false } : r.status === "succeeded" ? { status: "succeeded", summary: "done", data: {} } : null,
    }));
  },
  async listRunAttempts() {
    return [...runs.values()].map((r) => ({ run_id: r.id, attempt: 2, worker_id: transcriptWorker }));
  },
};
const scanner = new PatternEgressScanner(async () => []);
let bodies: string[] = [];

beforeEach(() => {
  bodies = [];
  transcriptWorker = "host:1:0";
  storage.ranges = [];
  history.replaceState(null, "", "/app/");
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => "visible");
  vi.stubGlobal("fetch", vi.fn(async (raw: string) => {
    const url = new URL(raw, "http://127.0.0.1");
    let value: unknown;
    let status = 200;
    const m = /^\/api\/v1\/items\/([^/]+)\/runs\/([^/]+)\/transcript$/.exec(url.pathname);
    if (m) {
      const r = await transcript({ store: fakeStore, scanner, storage }, decodeURIComponent(m[1]!), decodeURIComponent(m[2]!), url.searchParams);
      status = r.status;
      value = r.value;
    } else if (url.pathname === `/api/v1/items/${ITEM}`) value = detail;
    else if (url.pathname === "/api/v1/overview") value = overview;
    else return new Response(JSON.stringify({ error: "Not found." }), { status: 404 });
    const body = JSON.stringify(value);
    bodies.push(body);
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(path: string) {
  history.replaceState(null, "", path);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

const stepsNow = () => within(screen.getByRole("list", { name: "Transcript steps" })).getAllByRole("listitem");
const stepsOf = async () => within(await screen.findByRole("list", { name: "Transcript steps" })).getAllByRole("listitem");

describe("item page: Runs section", () => {
  it("lists status, kind and attempt, took and tokens, worker and started, the error on its second line, and links a stored transcript", async () => {
    mount(`/app/items/${ITEM}`);
    const table = await screen.findByRole("table", { name: "Runs" });
    const head = within(table).getAllByRole("columnheader").map((h) => h.textContent);
    expect(head).toEqual(["Status", "Run", "Detail", "Worker", "Started", "Transcript"]);
    const failed = table.querySelector(`tr[data-run="${FAILED}"]`)!;
    expect(failed.querySelector("[data-cell-title]")!.textContent).toBe("Implement #2");
    expect(failed.querySelector("[data-row-second]")!.textContent).toContain("Project checks failed");
    expect(failed.textContent).toContain("took 3m");
    // The raw code is behind Details (data-raw), not in the row's text.
    expect(failed.querySelector("[data-raw]")?.textContent).toContain("checks_failed");
    const worker = failed.querySelector("[data-id]")!;
    expect(failed.querySelector("details:not([data-raw])")).toBeNull();
    fireEvent.mouseEnter(worker.parentElement!);
    expect(within(failed).getByRole("tooltip").textContent).toBe("host:1:0");
    expect(failed.textContent).toContain("1.5k");
    expect(within(failed).getByRole("link", { name: "Open" }).getAttribute("href")).toBe(`/app/items/${ITEM}/runs/${FAILED}`);
    expect(within(table.querySelector(`tr[data-run="run_none"]`)!).queryByRole("link")).toBeNull();

    fireEvent.click(within(failed).getByRole("link", { name: "Open" }));
    expect(location.pathname).toBe(`/app/items/${ITEM}/runs/${FAILED}`);
    expect(await screen.findByRole("status", { name: "Run outcome" })).toBeTruthy();
  });
});

describe("transcript view", () => {
  it("a failed run: the outcome at the top, then its steps in order", async () => {
    mount(`/app/items/${ITEM}/runs/${FAILED}`);
    const outcome = await screen.findByRole("status", { name: "Run outcome" });
    expect(outcome.textContent).toContain("Failed: Project checks failed");
    expect(outcome.textContent).toContain("npm test failed");
    const steps = await stepsOf();
    // The outcome comes before the steps in the document.
    expect(outcome.compareDocumentPosition(steps[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(steps.map((s) => s.getAttribute("data-step"))).toEqual(["system", "text", "tool_use", "tool_result", "tool_use", "tool_result", "tool_use", "tool_result", "text", "result"]);
    expect(steps[6]!.textContent).toContain("npm test");
  });

  it("the footer names the worker as plain 'worker N', never the raw ID, as the Runs row does", async () => {
    transcriptWorker = "host:123:4";
    mount(`/app/items/${ITEM}/runs/${FAILED}`);
    const outcome = await screen.findByRole("status", { name: "Run outcome" });
    expect(outcome.textContent).toContain("worker 4");
    expect(outcome.textContent).not.toContain("host:123:4");
    expect(document.body.textContent).not.toContain("host:123:4");
  });

  it("the Runs row and the transcript footer name the same worker the same way", async () => {
    mount(`/app/items/${ITEM}`);
    const table = await screen.findByRole("table", { name: "Runs" });
    const row = table.querySelector(`tr[data-run="${FAILED}"]`)!;
    expect(row.textContent).toContain("worker 0");
    fireEvent.click(within(row as HTMLElement).getByRole("link", { name: "Open" }));
    const outcome = await screen.findByRole("status", { name: "Run outcome" });
    expect(outcome.textContent).toContain("worker 0");
  });

  it("collapses assistant text past five lines and tool results by default, and highlights errors", async () => {
    mount(`/app/items/${ITEM}/runs/${FAILED}`);
    const steps = await stepsOf();
    const text = steps[1]!;
    expect(text.textContent).toContain("It decides the defaults.");
    expect(text.textContent).not.toContain("That is the plan.");
    fireEvent.click(within(text).getByRole("button", { name: /Show all 7 lines/ }));
    expect(text.textContent).toContain("That is the plan.");

    const result = steps[3]!;
    expect(result.textContent).not.toContain("DEFAULTS");
    const toggle = within(result).getByRole("button", { name: /Show result/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(result.textContent).toContain("export const DEFAULTS");

    expect(steps[7]!.getAttribute("data-error")).toBe("true");
    expect(steps[7]!.className).toMatch(/pill-bad/);
    expect(steps[9]!.getAttribute("data-error")).toBe("true");
    expect(steps[2]!.getAttribute("data-error")).toBeNull();
  });

  it("a planted secret: its step shows [withheld: <rule>] and the secret is in neither the response nor the page", async () => {
    const { container } = mount(`/app/items/${ITEM}/runs/${LEAKY}`);
    const steps = await stepsOf();
    const withheld = steps.find((s) => s.textContent!.includes("[withheld: github_token]"))!;
    expect(withheld).toBeTruthy();
    expect(within(withheld).queryByRole("button")).toBeNull();
    expect(container.innerHTML).not.toContain(SECRET);
    expect(document.body.innerHTML).not.toContain(SECRET);
    for (const b of bodies) expect(b).not.toContain(SECRET);
    expect(steps[0]!.textContent).toContain("Checking the remote.");
  });

  it("jumps to the last 20 steps of a failed run, reading from the end", async () => {
    mount(`/app/items/${ITEM}/runs/${FAILED}`);
    await stepsOf();
    storage.ranges = [];
    fireEvent.click(screen.getByRole("button", { name: "Jump to the last 20 steps" }));
    await screen.findByRole("button", { name: "Show from the start" });
    const steps = await stepsOf();
    expect(steps.at(-1)!.getAttribute("data-step")).toBe("result");
    expect(steps.length).toBeLessThanOrEqual(20);
    // A size probe (0, 0) and the tail range: never a read from the start of a long file.
    expect(storage.ranges.length).toBeGreaterThan(0);
    expect(storage.ranges[0]).toMatchObject({ start: 0, end: 0 });
  });

  it("offers the jump only for a failed run", async () => {
    mount(`/app/items/${ITEM}/runs/${LEAKY}`);
    await stepsOf();
    expect(screen.queryByRole("button", { name: "Jump to the last 20 steps" })).toBeNull();
  });

  it("the step-type filter shows only matching steps", async () => {
    mount(`/app/items/${ITEM}/runs/${FAILED}`);
    await stepsOf();
    const group = screen.getByRole("group", { name: "Step type" });
    fireEvent.click(within(group).getByRole("button", { name: "Edits" }));
    await waitFor(() => expect(stepsNow().map((s) => s.textContent)).toEqual([expect.stringContaining("Edit")]));
    fireEvent.click(within(group).getByRole("button", { name: "Commands" }));
    await waitFor(() => expect(stepsNow().map((s) => s.textContent)).toEqual([expect.stringContaining("npm test")]));
    expect(within(group).getByRole("button", { name: "Commands" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("a transcript that is not stream-json shows as plain lines", async () => {
    mount(`/app/items/${ITEM}/runs/${PLAIN}`);
    const steps = await stepsOf();
    expect(steps.map((s) => s.querySelector("pre")!.textContent)).toEqual(["starting the agent", "not json: { broken", "step two finished"]);
    expect(screen.getByText(/shown as plain lines/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a running run: waits for the first output, polls every 3 s for new steps, and stops polling once the run ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const LIVE = "run_live";
    const live = run(LIVE, "running", { finished_at: null });
    detail.runs.push(live);
    const line = (text: string) => `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`;
    const calls = () => vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes(`/runs/${LIVE}/transcript`)).length;
    try {
      mount(`/app/items/${ITEM}/runs/${LIVE}`);
      expect(await screen.findByText("Waiting for the agent's first output")).toBeTruthy();
      expect(document.querySelector("[aria-busy]")).toBeNull();

      files[LIVE] = line("Reading the code first.");
      await vi.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(stepsNow().map((s) => s.textContent)).toEqual([expect.stringContaining("Reading the code first.")]));

      files[LIVE] += line("Now the test.");
      await vi.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(stepsNow()).toHaveLength(2));

      Object.assign(live, { status: "succeeded", finished_at: "2026-11-07T00:03:00.000Z" });
      await vi.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(screen.getByRole("status", { name: "Run outcome" }).textContent).toContain("Succeeded"));
      const after = calls();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(calls()).toBe(after);
    } finally {
      detail.runs.pop();
      delete files[LIVE];
      vi.useRealTimers();
    }
  });

  it("a finished run's transcript is not polled", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mount(`/app/items/${ITEM}/runs/${FAILED}`);
      await stepsOf();
      const reads = () => vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/transcript")).length;
      const before = reads();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(reads()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unknown run shows the error without crashing", async () => {
    mount(`/app/items/${ITEM}/runs/run_nope`);
    expect((await screen.findByRole("alert")).textContent).toContain("404");
  });
});
