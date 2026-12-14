import { describe, expect, it } from "vitest";
import type { AgentRunResult } from "../src/shared/agent-runner.js";
import type { Run, StateChange, WorkItem } from "../src/shared/types.js";
import type { Worker } from "../src/worker/runner.js";
import type { RunCall } from "../src/worker/run-kind.js";
import { answersDetail, type DecisionAnswer } from "../src/shared/command-notes.js";
import { renderRevision, renderWorkItem } from "../src/worker/support.js";
import triage from "../src/worker/runs/triage/triage.run.js";
import { triageSpec } from "./helpers/fakes/config.js";

// Owner answers (design 04-agents.md): the answers stored on an approval bind every later spec of the item and its
// phases. The triage prompt carries them, and the controller holds a spec that drops one for `/approve`.

const ANSWERS: DecisionAnswer[] = [
  { question: "Which events does the calendar list?", answer: "Upcoming 7 days", accepted_default: false },
  { question: "Show the last sync?", answer: "yes", accepted_default: true },
];
const HEAD = "## Owner answers (binding)";
const change = (reason: string, detail: Record<string, unknown> | null = null) => ({ reason, detail }) as unknown as StateChange;

/** A fake worker whose store holds `changes` by item ID and whose agent returns the clean spec, recording each prompt and read. */
function fakeWorker(changes: Record<string, StateChange[]>) {
  const prompts: string[] = [];
  const reads: string[] = [];
  const w = {
    d: { store: { listStateChanges: async (id: string) => (reads.push(id), changes[id] ?? []) } },
    withIndex: async (prompt: string) => prompt,
    agent: async (_r: Run, _i: WorkItem, _h: unknown, _s: AbortSignal, role: { prompt: string }) => {
      prompts.push(role.prompt);
      return { output: { ...triageSpec, decisions: [] }, transcript: "t" } as unknown as AgentRunResult;
    },
  } as unknown as Worker;
  return { w, prompts, reads };
}

const ITEM = {
  id: "wi_1", source: { link: "https://example.test/1" }, problem: "Show the calendar.", issue_text: "Show the calendar's events.",
  revision_count: 0, spec_feedback: null, parent_id: null, allowed_paths: [], done_criteria: [], tier: 2, title: "Calendar",
} as unknown as WorkItem;

async function prompt(item: WorkItem, changes: Record<string, StateChange[]>) {
  const { w, prompts, reads } = fakeWorker(changes);
  const call = {
    run: { id: "run_1" } as Run, item, signal: new AbortController().signal, model: "cheap", handle: {},
    step: async (_id: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as RunCall;
  await triage.execute(w, call);
  return { text: prompts[0]!, reads };
}

const approved = { wi_1: [change("triaged"), change("spec_approved", answersDetail(ANSWERS))] };

describe("the triage prompt with stored owner answers", () => {
  it("a spec conflict revision gets the section above the request, each answer verbatim", async () => {
    const item = { ...ITEM, revision_count: 1, spec_feedback: "The implementer could not meet a done criterion inside the spec:\n\nneeds web/x.tsx" };
    const { text } = await prompt(item, approved);
    expect(text).toContain(HEAD);
    expect(text).toContain("Answer: Upcoming 7 days (not the default)");
    expect(text).toContain("overrides the request's wording");
    expect(text.indexOf(HEAD)).toBeLessThan(text.indexOf("## Original issue"));
  });

  it("a /revise gets the section above the request", async () => {
    const item = { ...ITEM, revision_count: 2, spec_feedback: "Keep the list short." };
    const { text } = await prompt(item, approved);
    expect(text.indexOf(HEAD)).toBeGreaterThan(-1);
    expect(text.indexOf(HEAD)).toBeLessThan(text.indexOf("## Original issue"));
    expect(text).toContain("Upcoming 7 days");
  });

  it("a re-triage gets the section above the request", async () => {
    const { text } = await prompt(ITEM, approved);
    expect(text.indexOf(HEAD)).toBeGreaterThan(-1);
    expect(text.indexOf(HEAD)).toBeLessThan(text.indexOf("## Problem"));
    expect(text).toContain("Upcoming 7 days");
  });

  it("a split's phase gets its parent's split answers", async () => {
    const phase = { ...ITEM, id: "wi_2", parent_id: "wi_p" } as unknown as WorkItem;
    const { text, reads } = await prompt(phase, { wi_p: [change("split_approved", { phases: 2, ...answersDetail(ANSWERS) })] });
    expect(reads).toEqual(["wi_2", "wi_p"]);
    expect(text.indexOf(HEAD)).toBeLessThan(text.indexOf("## Problem"));
    expect(text).toContain("Upcoming 7 days");
  });

  it("with no stored answers the prompt is the same as before", async () => {
    expect((await prompt(ITEM, {})).text).toBe(renderWorkItem(ITEM, { includeSpec: false }));
    const revision = { ...ITEM, revision_count: 1, spec_feedback: "x" };
    expect((await prompt(revision, { wi_1: [change("spec_approved", { note: "n" })] })).text).toBe(renderRevision(revision));
  });
});
