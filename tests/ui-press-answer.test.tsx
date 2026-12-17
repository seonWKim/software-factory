// @vitest-environment jsdom
// @ts-nocheck -- tsconfig.test.json has no DOM or JSX; like the other ui tests this file typechecks under the web config.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchDialog } from "../web/src/search.js";
import { ChatDecision } from "../web/src/views/chat-decision.js";
import { ChatHeld } from "../web/src/views/chat-held.js";
import { installDialogStub } from "./ui-shell-fixtures.js";
import { NeedsList } from "../web/src/views/task-work.js";

// A press ends in what happened or in why not, never at "sent" (design 09-dashboard-item-commands, 2026-12-12): a
// command the controller answers later is read until its answer on a Needs you row and in the chat, ⌘K's Approve says
// its refusal, and a confirmed chat write the factory refused says so.

installDialogStub();

const AT = "2026-12-12T00:00:00.000Z";
const cmd = (name: string) => ({ name, usage: `/${name}`, description: name, allowed: true, reason: null });
const ITEM = {
  id: "wi_1", source: { type: "local", id: "t1", link: "local:t1" }, title: "Fix the build", item_phase: "needs_you", stage: "RUNNING", tier: 2, kind: null,
  blocked_on: "human", blocked_reason: "failed_implement", close_reason: null, run_status: null, change_ref: null, change_url: null, since: AT, updated_at: AT, version: 3,
  dependents: 0, conflicts: { automatic: 0, person: 0 }, need: { reason: "npm test failed", anchor: null }, commands: [cmd("retry"), cmd("reject")],
};
const REFUSAL = "`/retry` was not applied: the change is over its size limit.";

let posts: object[];
let postReply: object;
let replies: object[];
let decision: object;
let heldResult: object;
let item: typeof ITEM;

beforeEach(() => {
  posts = [];
  replies = [];
  item = ITEM;
  postReply = { seq: 7, command: "retry" };
  decision = { waiting: true, title: "Fix the build", why: { code: "person", reason_code: "failed_implement", params: {}, alarms: [], refs: [], next_actor: "human" }, in_short: null, evidence: null, commands: [cmd("retry")], proposals: [], advice: null, main_action: null, failure: null };
  heldResult = { state: "confirmed", reason: null };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.split("?")[0]!;
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      return Response.json(path === "/api/v1/chat/held" ? { state: "confirmed" } : postReply, { status: path.startsWith("/api/v1/chat") ? 200 : 202 });
    }
    const body = {
      "/api/v1/session": { as_of: AT, csrf_token: "tok", commands_enabled: true, actor: "local:me", actor_source: "environment" },
      "/api/v1/commands": { capabilities: [{ id: "items.command" }] },
      "/api/v1/items": { as_of: AT, total: 1, items: [item], facets: { allStates: 1, state: {} }, counts: { open: 1, running: 0 } },
      "/api/v1/items/wi_1": { item, timeline: [], runs: [], replies },
      "/api/v1/chat/decision": decision,
      "/api/v1/items/wi_1/changes": url.includes("path=") ? { files: [], file: { path: "a.ts", diff: "+one", withheld: false, truncated: false } } : { files: [{ path: "a.ts", added: 1, removed: 0 }] },
      "/api/v1/chat/held": heldResult,
    }[path];
    return body === undefined ? Response.json({ error: "Not found." }, { status: 404 }) : Response.json(body);
  }));
});
afterEach(() => {
  cleanup();
  document.querySelectorAll("[data-toast]").forEach((e) => e.remove());
  vi.unstubAllGlobals();
});

const reply = (refusal: string | null) => ({ seq: 7, command: "retry", created_at: AT, handled_at: AT, refusal, refusal_code: refusal ? "over_cap_note" : null });
function mount(ui: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["/api/v1/items"], { items: [item] });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("a Needs you row's command the controller answers later", () => {
  async function retry() {
    mount(<NeedsList items={[ITEM]} />);
    const row = document.querySelector<HTMLElement>('li[data-key="wi_1"]')!;
    const shortcut = () => row.querySelector<HTMLButtonElement>("[data-shortcut]")!;
    await waitFor(() => expect(shortcut().disabled).toBe(false));
    fireEvent.click(shortcut());
    await waitFor(() => expect(posts).toEqual([{ command: "retry" }]));
    return { row, shortcut };
  }

  it("a refused Retry says why on the row, and Retry can be pressed again", async () => {
    replies = [reply(REFUSAL)];
    const { row, shortcut } = await retry();
    await waitFor(() => expect(within(row).getByRole("alert").textContent).toBe("The plan is over its size limit. Add a note with a new limit first."));
    expect(row.textContent).not.toContain("Sent, waiting…");
    expect(shortcut().disabled).toBe(false);
  });

  it("an applied Retry stops saying Sent, waiting… once it is handled", async () => {
    replies = [reply(null)];
    const { row } = await retry();
    await waitFor(() => expect(row.textContent).not.toContain("Sent, waiting…"));
    await waitFor(() => expect(row.querySelector("[role=alert]")).toBeNull());
  });

  it("a Retry no controller pass has taken yet reads Sent, waiting…", async () => {
    replies = [{ ...reply(null), handled_at: null }];
    const { row, shortcut } = await retry();
    await waitFor(() => expect(row.textContent).toContain("Sent, waiting…"));
    expect(shortcut().disabled).toBe(true);
  });
});

describe("Approve from ⌘K", () => {
  it("a refused Approve shows the refusal, not 'Approve sent'", async () => {
    item = { ...ITEM, blocked_reason: "too_large", commands: [cmd("approve")] };
    postReply = { seq: 7, command: "approve", outcome: "refused", refusal_code: "not_allowed", refusal: "`/approve` was not applied: only the owner may send this command.", state: { stage: "RUNNING", blocked_on: "human", blocked_reason: "too_large", phase: "x", label: null } };
    const closed = vi.fn();
    mount(<SearchDialog navigate={() => undefined} onClose={closed} />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "approve" } });
    fireEvent.click(await screen.findByText(/^Approve.*Fix the build/));
    await waitFor(() => expect(closed).toHaveBeenCalled());
    expect(document.querySelector("[data-toast]")!.textContent).toBe("Not sent: /approve was not applied: only the owner may send this command.");
  });
});

describe("the chat's decision card", () => {
  const press = async () => fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

  it("a command the controller refuses later ends as the refusal, not as sent", async () => {
    replies = [reply(REFUSAL)];
    mount(<ChatDecision item="wi_1" token="tok" />);
    await press();
    await waitFor(() => expect(document.querySelector("[data-chat-decision]")!.textContent).toContain("The plan is over its size limit. Add a note with a new limit first."));
  });

  it("Reject with an empty reply box asks for the reason in its dialog, and sends it", async () => {
    decision = { ...decision, commands: [{ ...cmd("reject"), changes_nothing: true }] };
    mount(<ChatDecision item="wi_1" token="tok" />);
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog", { name: "Reject Fix the build" });
    expect(posts).toEqual([]);
    fireEvent.click(within(dialog).getByRole("radio", { name: "not needed" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm reject" }));
    await waitFor(() => expect(posts).toEqual([{ item: "wi_1", command: "reject", note: "not needed" }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps what the press did once the item no longer waits", async () => {
    postReply = { seq: 7, command: "retry", outcome: "applied", refusal: null };
    mount(<ChatDecision item="wi_1" token="tok" />);
    await screen.findByRole("button", { name: "Retry" });
    decision = { ...decision, waiting: false };
    await press();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
    expect(document.querySelector("[data-decision-result]")!.textContent).toBe("Done");
  });
});

describe("the chat's Confirm", () => {
  const held = (state?: string) => <ChatHeld held={[{ id: "hw_1", tool: "add_task", summary: "Fix login", state }]} token="tok" onAnswered={() => undefined} />;

  it("a confirmed write the factory refused says it did not run and why", async () => {
    heldResult = { state: "refused", reason: "only the owner may send this command." };
    mount(held("confirmed"));
    expect((await screen.findByRole("alert")).textContent).toBe("This did not run: The factory did not make this change. Ask again if you still want it.");
    expect(document.body.textContent).not.toContain("Adding");
  });

  it("one the factory took keeps its confirmation", async () => {
    mount(held("confirmed"));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.getByRole("status").textContent).toBe("Confirmed. Adding “Fix login”.");
  });
});

describe("the chat card follows the build", () => {
  const ready = () => ({ ...decision, stage: "REVIEW", merge: { enabled: true, reason: null }, has_changes: true, commands: [cmd("merge"), cmd("revise")] });
  const reads = () => vi.mocked(fetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/changes"));

  it("reads no changed files while the build is not ready, and shows its stage", async () => {
    decision = { ...decision, stage: "RUNNING", merge: { enabled: false, reason: "not waiting for a merge" } };
    mount(<ChatDecision item="wi_1" token="tok" />);
    await waitFor(() => expect(document.querySelector("[data-build-state]")?.textContent).toContain("Being built"));
    expect(reads()).toEqual([]);
    expect(document.querySelector("[data-build-changes]")).toBeNull();
  });

  it.each(["NEW", "READY", "RUNNING", "REVIEW", "CLOSED", "SOMETHING_ELSE"])("stage %s reads as a phrase and a next step, its code only in the details", async (stage) => {
    decision = { ...decision, stage, merge: { enabled: false, reason: "not waiting for a merge" } };
    mount(<ChatDecision item="wi_1" token="tok" />);
    await waitFor(() => expect(document.querySelector("[data-build-state]")).not.toBeNull());
    const line = document.querySelector("[data-build-state]")!.textContent ?? "";
    expect(line).not.toContain(stage);
    expect(line.endsWith("Needs you: choose one of the buttons above.")).toBe(true);
    const details = [...document.querySelectorAll("details")].find((d) => d.textContent?.includes(stage));
    expect(details).toBeTruthy();
  });

  it("a ready build says what to do next and shows no stage code", async () => {
    decision = ready();
    mount(<ChatDecision item="wi_1" token="tok" />);
    await waitFor(() => expect(document.querySelector("[data-build-state]")?.textContent).toBe("Ready to merge. Needs you: merge it, or change something first."));
  });

  it("a ready build with no branch to show reads no changed files, and still offers Merge", async () => {
    decision = { ...ready(), has_changes: false };
    mount(<ChatDecision item="wi_1" token="tok" />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Merge" })).toBeTruthy());
    expect(reads()).toEqual([]);
    expect(document.querySelector("[data-build-changes]")).toBeNull();
  });

  it("a ready build lists the files and opens a diff on the owner's pick; Merge is sent only by the click", async () => {
    decision = ready();
    mount(<ChatDecision item="wi_1" token="tok" />);
    await waitFor(() => expect(document.querySelector('[data-file="a.ts"]')).not.toBeNull());
    expect(posts).toEqual([]);
    expect(reads().some((u) => u.includes("path="))).toBe(false);
    fireEvent.click(within(document.querySelector('[data-file="a.ts"]')).getByRole("button"));
    await waitFor(() => expect(document.querySelector("[data-diff]")?.textContent).toBe("+one"));
    expect(posts).toEqual([]);
    expect(screen.getByRole("button", { name: "Change something" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    await waitFor(() => expect(posts).toEqual([{ item: "wi_1", command: "merge" }]));
  });
});
