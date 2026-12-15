// @vitest-environment jsdom
// @ts-nocheck -- tsconfig.test.json has no DOM or JSX; like the other ui tests this file typechecks under the web config.
import { fireEvent, screen, within, cleanup } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { itemDecision } from "../src/shared/item-decision.js";
import { FACTORY_MSG, box, decideCmd as cmd, decideDetail as detail, decideState, installDecideFixtures, item, mountDecide as mount } from "./ui-shell-fixtures.js";

// The item page's DecisionCard (design 09-dashboard-item-commands): first on the page while the owner is next, the
// question (the reason), the evidence it is based on (the newest factory message, In short, a permission ask's
// paths), then one button per action the decision takes, each with data-action and its command. The page body has no
// command prose: the command help is behind ? and ⌘K. Every control has a name. The owner reads "you", a worker
// "worker N", their IDs in a tooltip.

installDecideFixtures();

describe("item page: DecisionCard", () => {
  const pause = (thread?: object[]) => detail({
    item: item({ stage: "QUEUED", blocked_on: null, blocked_reason: null, why: { code: "paused", reason_code: "paused_model_credential", params: {}, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null } }),
    commands: ["verdict", "revise", "reject"].map(cmd), spec: null, ...(thread ? { thread } : {}),
  });
  const REFUSAL = { ...FACTORY_MSG, seq: 9, kind: "refused", anchor: "msg-9", body: "`/retry` was not applied: there is no failed run to retry." };

  it("during the model credential pause the card offers Add model credential, no Good, Bad or Feedback, and no empty Based on", async () => {
    decideState.body = pause();
    mount();
    const decide = await screen.findByRole("region", { name: "What you need to decide" });
    const add = await within(decide).findByRole("button", { name: "Add model credential" });
    expect(within(decide).queryByRole("button", { name: "Good" })).toBeNull();
    expect(within(decide).queryByRole("button", { name: "Bad" })).toBeNull();
    expect(within(decide).queryByRole("button", { name: "Feedback" })).toBeNull();
    expect(within(decide).queryByText("Based on")).toBeNull();
    fireEvent.click(add);
    expect(await screen.findByRole("dialog", { name: "Add a model credential" })).toBeTruthy();
  });

  it("on a New item during the pause the card shows Add context and Attach, and no revise form opens", async () => {
    const p = pause();
    p.item = { ...p.item, stage: "NEW" };
    decideState.body = p;
    mount();
    const decide = await screen.findByRole("region", { name: "What you need to decide" });
    const ctx = await within(decide).findByRole("button", { name: "Add context" });
    await vi.waitFor(() => expect((ctx as HTMLButtonElement).disabled).toBe(false));
    expect(within(decide).getByRole("button", { name: "Attach" })).toBeTruthy();
    expect(within(decide).queryByRole("button", { name: "Revise" })).toBeNull();
    const wrap = decide.querySelector("[data-decision-actions] [data-add-context]");
    expect(wrap).toBeTruthy();
    expect(wrap?.className).not.toMatch(/(^|\s)-?m[ty]-/);
    fireEvent.click(ctx);
    const dialog = await screen.findByRole("dialog");
    for (const f of ["In short", "Scope", "Allowed paths"]) expect(within(dialog).queryByText(f)).toBeNull();
    expect(within(dialog).getAllByRole("textbox")).toHaveLength(1);
    expect(dialog.textContent).not.toContain("current");
  });

  it("with a spec Revise opens the five-section form; without one (not New) it opens one Add context textarea", async () => {
    mount();
    const decide = await box();
    fireEvent.click(within(decide).getByRole("button", { name: "Revise" }));
    const form = await screen.findByRole("dialog", { name: "Revise Check the scope in CI" });
    expect([...form.querySelectorAll("[data-revise-section]")].map((x) => x.getAttribute("data-revise-section"))).toEqual(["In short", "Problem", "Done when", "Scope", "Allowed paths"]);
    expect(form.textContent).toContain("The factory writes a new plan from your comments.");
    cleanup();
    decideState.body = detail({ spec: null });
    mount();
    const again = await box();
    expect(within(again).queryByRole("button", { name: "Attach" })).toBeNull();
    fireEvent.click(within(again).getByRole("button", { name: "Revise" }));
    const modal = await screen.findByRole("dialog", { name: "Add context Check the scope in CI" });
    expect(within(modal).getAllByRole("textbox")).toHaveLength(1);
    expect(modal.querySelector("[data-revise-section]")).toBeNull();
  });

  it("during the pause a refusal as the newest factory message is not shown under Based on", async () => {
    decideState.body = pause([REFUSAL]);
    mount();
    const decide = await screen.findByRole("region", { name: "What you need to decide" });
    await within(decide).findByRole("button", { name: "Add model credential" });
    expect(within(decide).queryByRole("button", { name: "Good" })).toBeNull();
    expect(within(decide).queryByRole("button", { name: "Bad" })).toBeNull();
    expect(within(decide).queryByText("Based on")).toBeNull();
    expect(decide.querySelector("[data-decision-evidence]")).toBeNull();
    expect(decide.textContent).not.toContain("was not applied");
  });

  it("at merge_pending renders one card whose button row is Merge and the menu, and the note's Good, Bad and Feedback, each action with data-action", async () => {
    decideState.body = detail({
      item: item({ stage: "MERGE_PENDING", blocked_reason: null, merge: { enabled: true, reason: null }, why: { code: "merge", reason_code: "person", params: { reason: "Ready to merge" }, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null } }),
      commands: ["verdict", "reject"].map(cmd), spec: null,
    });
    mount();
    const decide = await screen.findByRole("region", { name: "What you need to decide" });
    expect(document.querySelectorAll("[data-decision-card]")).toHaveLength(1);
    await vi.waitFor(() => expect((within(decide).getByRole("button", { name: "Merge" }) as HTMLButtonElement).disabled).toBe(false));
    const row = decide.querySelector("[data-decision-actions]")!;
    const buttons = [...row.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Merge", "⋯"]);
    expect(buttons[0]!.dataset.action).toBe("merge");
    const judge = [...decide.querySelectorAll<HTMLElement>("[data-decision-note] button[data-action]")];
    expect(judge.map((b) => [b.textContent, b.dataset.action])).toEqual([["Good", "verdict"], ["Bad", "verdict"], ["Feedback", "verdict"]]);
    // The "…" menu's entries are actions too: Verdict and Reject, each with its command.
    fireEvent.click(within(decide).getByRole("button", { name: "More commands" }));
    expect(screen.getAllByRole("menuitem").map((m) => [m.textContent, m.dataset.action])).toEqual([["Verdict", "verdict"], ["Reject", "reject"]]);
    expect(decide.querySelectorAll("textarea")).toHaveLength(1);
  });

  it("shows the latest factory message above the note box, with a Show in thread link to its anchor", async () => {
    const older = { ...FACTORY_MSG, seq: 3, anchor: "msg-3", at: "2026-11-11T00:00:00.000Z", body: "An older message." };
    decideState.body = detail({ thread: [older, FACTORY_MSG] });
    mount();
    const decide = await box();
    const context = decide.querySelector("[data-decision-evidence] [data-decide-context]") as HTMLElement;
    expect(context.textContent).toContain("Spec ready for approval");
    expect(context.textContent).not.toContain("older");
    expect(within(context).getByRole("link", { name: "Show in thread" }).getAttribute("href")).toBe("#msg-7");
    expect(context.compareDocumentPosition(within(decide).getByRole("textbox", { name: "Note" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("at spec approval renders the card first: the question, its evidence, then Approve, Revise and Reject, each sending its command", async () => {
    mount();
    const decide = await box();
    // First: after the title, before the facts, the thread, the runs and the timeline.
    const title = screen.getByRole("heading", { name: "Check the scope in CI" });
    expect(title.compareDocumentPosition(decide) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const later of [screen.getByText("Low risk: merges without asking"), screen.getByRole("region", { name: "Thread" }), screen.getByRole("region", { name: "Runs" }), screen.getByRole("region", { name: "Timeline" })]) {
      expect(decide.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    // The question, then the evidence, then the buttons.
    const question = decide.querySelector("[data-decision-question]")!;
    const evidence = decide.querySelector("[data-decision-evidence]")!;
    const actions = decide.querySelector("[data-decision-actions]")!;
    expect(within(question as HTMLElement).getByTestId("why").textContent).toBe("Waiting for a person to approve the plan");
    expect(question.compareDocumentPosition(evidence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(evidence.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(evidence as HTMLElement).getByRole("region", { name: "In short" }).textContent).toContain("TO-BE: CI checks the scope.");
    expect(within(decide).getByRole("radiogroup", { name: "1. Fail the job, or only warn?" })).toBeTruthy();
    expect((within(decide).getByRole("radio", { name: "Fail the job(default)" }) as HTMLInputElement).checked).toBe(true);
    expect((within(decide).getByRole("textbox", { name: "Answer 2" }) as HTMLInputElement).value).toBe("scope");
    // Approve, Revise and Reject, all in view, whatever order the API gives them; approve, the one the state asks for, is first and the one primary button.
    const buttons = [...actions.querySelectorAll<HTMLButtonElement>(":scope > span > button[data-action]")];
    expect(buttons.map((b) => [b.textContent, b.dataset.action])).toEqual([["Approve", "approve"], ["Revise", "revise"], ["Reject", "reject"]]);
    expect(within(decide).queryByRole("button", { name: "More commands" })).toBeNull();
    expect(buttons[0]!.className).toContain("bg-accent");
    expect(buttons[1]!.className).not.toContain("bg-accent");
    // Reject sends its existing command through the item commands route, after its dialog.
    fireEvent.click(buttons[2]!);
    const dialog = screen.getByRole("dialog", { name: "Reject Check the scope in CI" });
    fireEvent.click(within(dialog).getByRole("radio", { name: "duplicate" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm reject" }));
    await vi.waitFor(() => expect(decideState.posts).toEqual([{ url: "/api/v1/items/wi_9f3c2a/commands", body: { command: "reject", note: "duplicate" } }]));
  });

  it("is absent when no person is needed, and a command the item API marks not allowed is disabled and sends nothing", async () => {
    decideState.body = detail({ commands: [{ ...cmd("approve"), allowed: false, reason: "not allowed (approve_spec)" }, cmd("revise")] });
    mount();
    const decide = await screen.findByRole("region", { name: "What you need to decide" });
    await vi.waitFor(() => expect((within(decide).getByRole("button", { name: "Revise" }) as HTMLButtonElement).disabled).toBe(false));
    const approve = within(decide).getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    expect(approve.dataset.action).toBe("approve");
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    await new Promise((r) => setTimeout(r, 20));
    expect(decideState.posts).toEqual([]);
  });

  it("a permission ask shows the paths it asks for as evidence, and its button allows them with +paths", async () => {
    const paths = ["web/src/x.tsx", "docs/y.md"];
    decideState.body = detail({
      item: item({ stage: "RUNNING", blocked_reason: "agent_needs_human", why: { code: "human", reason_code: "person", params: { reason: "May I edit these paths?" }, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null } }),
      commands: [{ ...cmd("retry"), paths }, cmd("revise"), cmd("reject")], spec: null,
    });
    mount();
    const decide = await screen.findByRole("region", { name: "What you need to decide" });
    const evidence = decide.querySelector<HTMLElement>("[data-decision-evidence]")!;
    expect([...evidence.querySelectorAll("[data-asked-paths] code")].map((c) => c.textContent)).toEqual(paths);
    const allow = within(decide).getByRole("button", { name: "Allow these files" }) as HTMLButtonElement;
    expect(allow.dataset.action).toBe("retry");
    expect(within(decide).queryByRole("button", { name: "Retry" })).toBeNull();
    await vi.waitFor(() => expect(allow.disabled).toBe(false));
    fireEvent.click(allow);
    await vi.waitFor(() => expect(decideState.posts).toEqual([{ url: "/api/v1/items/wi_9f3c2a/commands", body: { command: "retry", note: "+paths web/src/x.tsx docs/y.md" } }]));
  });

  it("an out_of_scope resolve failure shows Allow and resolve, whose dialog lists the files; Cancel sends nothing, Confirm sends /resolve +paths with its notes", async () => {
    const reply = { ...FACTORY_MSG, kind: "run_failed", body: "Reply `/resolve +paths a/b.ts` to allow them and resolve again. Changed files outside the conflicts and allowed_paths: a/b.ts" };
    decideState.body = detail({
      item: item({ stage: "RUNNING", blocked_reason: "merge_conflict", why: { code: "human", reason_code: "merge_conflict", params: {}, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null } }),
      commands: [{ ...cmd("resolve"), paths: ["a/b.ts"], out_of_scope: true }, cmd("revise"), cmd("reject")], spec: null, thread: [reply],
    });
    mount();
    const decide = await screen.findByRole("region", { name: "What you need to decide" });
    const evidence = decide.querySelector<HTMLElement>("[data-decision-evidence]")!;
    expect(evidence.textContent).toContain("/resolve +paths a/b.ts");
    expect([...evidence.querySelectorAll("[data-asked-paths] code")].map((c) => c.textContent)).toContain("a/b.ts");
    const allow = within(decide).getByRole("button", { name: "Allow and resolve" }) as HTMLButtonElement;
    expect(allow.dataset.action).toBe("resolve");
    expect(allow.getAttribute("aria-haspopup")).toBe("dialog");
    await vi.waitFor(() => expect(allow.disabled).toBe(false));
    fireEvent.click(allow);
    const cancel = await screen.findByRole("dialog", { name: "Allow and resolve Check the scope in CI" });
    expect([...cancel.querySelectorAll("[data-allow-resolve] code")].map((c) => c.textContent)).toContain("a/b.ts");
    fireEvent.click(within(cancel).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(decideState.posts).toEqual([]);
    fireEvent.click(allow);
    const dialog = await screen.findByRole("dialog", { name: "Allow and resolve Check the scope in CI" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Notes for the resolve run (optional)" }), { target: { value: "Keep the moved file." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow and resolve" }));
    await vi.waitFor(() => expect(decideState.posts).toEqual([{ url: "/api/v1/items/wi_9f3c2a/commands", body: { command: "resolve", note: "+paths a/b.ts\nKeep the moved file." } }]));
  });
});

// The API's answer as the server gives it: `decision` is the server's own rule on the rest of the answer, and the
// failed run below is a live item's (run rows, code and detail as stored).
describe("item page: what happened, what to do and the one main button", () => {
  const served = (extra: object) => { const d = detail({ spec: null, ...extra }); return { ...d, decision: itemDecision(d) }; };
  const why = (reason_code: string, params: object = {}) => ({ code: "human", reason_code, params, alarms: [], holder_id: null, next_actor: "human", refs: [], ref_url: null });
  const stopped = (blocked_reason: string, reason_code: string, params: object = {}) =>
    item({ stage: "RUNNING", blocked_on: "human", blocked_reason, why: why(reason_code, params), merge: { enabled: false, reason: "not waiting for a merge" } });
  const run = (n: number, code: string, detail: string) => ({
    id: `run_i${n}`, kind: "implement", status: "failed", attempt: 1, started_at: "2026-12-10T00:00:00.000Z", finished_at: `2026-12-1${n}T00:00:00.000Z`,
    created_at: "2026-12-10T00:00:00.000Z", tokens: 5, error: { code, detail }, attempts: [],
  });
  const FAILED = { ...FACTORY_MSG, seq: 9, kind: "run_failed", anchor: "msg-9", body: "The build stopped. Comment `/retry` to run it again." };
  const TIMEOUT = "stop_check_timed_out: the gate Stop check `npm test` ran past its 2400000 ms limit; it was stopped and its process group killed";
  const show = async (extra: object) => {
    decideState.body = served(extra);
    mount();
    const card = await screen.findByRole("region", { name: "What you need to decide" });
    const details = card.querySelector("[data-decision-details]");
    const main = [...card.querySelectorAll<HTMLButtonElement>("button.bg-accent")];
    await vi.waitFor(() => expect(main[0]!.disabled).toBe(false));
    const plain = card.cloneNode(true) as HTMLElement;
    plain.querySelector("[data-decision-details]")?.remove();
    return { card, details, main, text: plain.textContent ?? "" };
  };
  /** No error code, typed command or ID in the card outside Details. */
  const isPlain = (text: string) => expect(text).not.toMatch(/[a-z]+_[a-z_]+|\/(retry|approve|revise|reject|resolve)\b|Rule of Two/);
  const failing = ["reject", "retry", "verdict"].map(cmd);

  it("a test timeout: says so in plain words and fills Retry; the stored error is under Details only", async () => {
    const c = await show({ item: stopped("recurring_failure", "recurring_own", { failure: `It failed (${TIMEOUT})` }), commands: failing, runs: [run(1, "agent_failed", TIMEOUT)], thread: [FAILED] });
    isPlain(c.text);
    expect(c.text).toContain("The tests ran past their time limit, so the factory stopped them.");
    expect(c.text).toContain("Retry when this computer is less busy.");
    expect(c.main.map((b) => b.textContent)).toEqual(["Retry"]);
    expect((c.details as HTMLDetailsElement).open).toBe(false);
    expect(c.details!.querySelector("summary")!.textContent).toBe("Details");
    expect(c.details!.textContent).toContain(`agent_failed: ${TIMEOUT}`);
    expect(within(c.details as HTMLElement).getByRole("link", { name: "Show in thread", hidden: true }).getAttribute("href")).toBe("#msg-9");
  });

  it("the same failure again: fills Revise, not Retry, and sends the words as the next try's notes where the item takes no revise", async () => {
    const c = await show({ item: stopped("recurring_failure", "recurring_own", { failure: "The checks or tests failed (x)" }), commands: failing, runs: [run(1, "tests_failed", "exit 1")] });
    isPlain(c.text);
    expect(c.text).toContain("Trying again as it is will likely fail the same way. Say what to change first.");
    expect(c.main.map((b) => b.textContent)).toEqual(["Revise"]);
    expect(within(c.card).getByRole("button", { name: "Retry" }).className).not.toContain("bg-accent");
    fireEvent.click(c.main[0]!);
    const dialog = await screen.findByRole("dialog", { name: "Revise Check the scope in CI" });
    expect(dialog.textContent).toContain("The plan stays as it is.");
    const send = within(dialog).getByRole("button", { name: "Send revise" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox", { name: "What should change?" }), { target: { value: "Use the fake clock." } });
    fireEvent.click(send);
    await vi.waitFor(() => expect(decideState.posts).toEqual([{ url: "/api/v1/items/wi_9f3c2a/commands", body: { command: "retry", note: "Use the fake clock." } }]));
  });

  it("a repeated failure of an item that takes revise: Revise sends revise", async () => {
    const c = await show({ item: stopped("repeated_failure", "repeated_implement"), commands: ["reject", "revise", "retry", "verdict"].map(cmd), runs: [run(1, "no_commits", "none")] });
    isPlain(c.text);
    expect(c.main.map((b) => [b.textContent, b.dataset.action])).toEqual([["Revise", "revise"]]);
    fireEvent.click(c.main[0]!);
    fireEvent.change(within(await screen.findByRole("dialog")).getByRole("textbox", { name: "What should change?" }), { target: { value: "Smaller." } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Send revise" }));
    await vi.waitFor(() => expect(decideState.posts.map((p) => p.body)).toEqual([{ command: "revise", note: "Smaller." }]));
  });

  it("a question about files: names them and fills Allow these files; the agent's own message is under Details", async () => {
    const c = await show({ item: stopped("agent_needs_human", "agent_needs_human"), commands: [cmd("reject"), cmd("revise"), { ...cmd("retry"), paths: ["docs/y.md"] }], thread: [{ ...FAILED, kind: "question" }] });
    isPlain(c.text);
    expect(c.text).toContain("The work needs files the plan doesn't allow.");
    expect(c.main.map((b) => b.textContent)).toEqual(["Allow these files"]);
    expect(c.details!.textContent).toContain("The build stopped.");
  });

  it("a question with no files keeps the agent's words on the card", async () => {
    const c = await show({ item: stopped("agent_needs_human", "agent_needs_human"), commands: ["reject", "revise", "retry"].map(cmd), thread: [{ ...FACTORY_MSG, kind: "question", body: "Which colour?" }] });
    expect(c.text).toContain("Which colour?");
    expect(c.details).toBeNull();
  });

  it("a plan that changes nothing here: Reject is the filled button, beside Revise, with no Approve and none of the plan's choices; at the last revision it does not offer another", async () => {
    const plan = { item: item({ merge: { enabled: false, reason: "not waiting for a merge" } }), thread: [FACTORY_MSG] };
    const c = await show({ ...plan, commands: ["reject", "revise"].map((n) => ({ ...cmd(n), changes_nothing: true })) });
    isPlain(c.text);
    expect(c.text).toContain("This plan changes nothing here.Reject it to close it, or revise it to get a different plan.");
    expect(c.main.map((b) => [b.textContent, b.dataset.action])).toEqual([["Reject", "reject"]]);
    expect(within(c.card).getByRole("button", { name: "Revise" })).toBeTruthy();
    expect(within(c.card).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(c.card).queryByRole("radiogroup")).toBeNull();
    fireEvent.click(c.main[0]!);
    expect(await screen.findByRole("dialog", { name: "Reject Check the scope in CI" })).toBeTruthy();
    cleanup();
    const last = await show({ ...plan, commands: [{ ...cmd("reject"), changes_nothing: true }] });
    expect(last.text).toContain("It can't be revised again, so reject it to close it.");
  });

  it("a plan: In short first, the choices made for you folded into one line that counts them, a question with no default open, Approve filled", async () => {
    const base = detail().spec;
    const c = await show({ item: item({ merge: { enabled: false, reason: "not waiting for a merge" } }), thread: [FACTORY_MSG], spec: { ...base, decisions: [...base.decisions, { question: "Which page?", options: [], default: null, reason: null, owner_only: false }] } });
    isPlain(c.text);
    expect(c.text).toContain("The plan is ready.");
    expect(c.main.map((b) => b.textContent)).toEqual(["Approve"]);
    const fold = c.card.querySelector<HTMLDetailsElement>("[data-decisions-made]")!;
    expect(fold.open).toBe(false);
    expect(fold.querySelector("summary")!.textContent).toBe("2 choices made for you");
    expect([...fold.querySelectorAll("legend")].map((l) => l.textContent)).toEqual(["1. Fail the job, or only warn?", "2. Name the step?"]);
    expect([...c.card.querySelectorAll("[data-decisions-open] legend")].map((l) => l.textContent)).toEqual(["3. Which page?"]);
    expect(c.details).toBeNull(); // the newest message is the plan the link opens
    const inShort = c.card.querySelector("[data-in-short]")!;
    expect(inShort.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(c.card).getByRole("link", { name: "Read the full plan" }).getAttribute("href")).toBe("#msg-7");
  });
});
