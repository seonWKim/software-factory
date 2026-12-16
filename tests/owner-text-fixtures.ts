// Shared setup of the owner-text tests (issue #758): the failed item as the server reasons about it, the alarms, and the
// helpers that read what an owner sees. Importing this file installs the shell fixtures and adds the failed item to them.
import { alarmCommand, alarmFullText, alarmText } from "../src/ui/alarms.js";
import { whyWaiting, withAlarms, type WhyInput } from "../src/ui/why.js";
import type { Alert } from "../src/interfaces/factory-store.js";
import { repeatedFailureLines } from "../src/controller/units/run-results/retry.js";

// tsconfig.test.json checks this file without JSX, so the shell fixtures (a .tsx module) load by a specifier the node check skips.
const FIXTURES = "./ui-shell-fixtures.js";
const { AT, RESPONSES, detail, items, overview, row, installShellFixtures, mount } = (await import(/* @vite-ignore */ FIXTURES)) as {
  AT: string;
  RESPONSES: Record<string, unknown>;
  detail: { item: Record<string, unknown> };
  items: { items: unknown[] };
  overview: Record<string, unknown>;
  row: (n: number, level: string, title: string, extra?: object) => Record<string, unknown>;
  installShellFixtures: () => void;
  mount: () => { container: HTMLElement };
};

installShellFixtures();

const SNAKE = /[a-z]+_[a-z]+/;
const KEBAB = /\b[a-z]+-[a-z]+\b/;

/** The text an owner reads: without `<code>` inside a disclosure, text shown as stored (`[data-raw]` outside a disclosure), scripts and styles. */
export function visibleText(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("details code, [data-raw]:not(details), script, style").forEach((n) => n.remove());
  const words: string[] = [];
  const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) words.push(n.textContent ?? "");
  return words.join(" ");
}

/** The internal names `text` shows: each snake_case or kebab-case token. */
export const internalNames = (text: string) => [...text.matchAll(new RegExp(`${SNAKE.source}|${KEBAB.source}`, "g"))].map((m) => m[0]);

export const RUN = "run_f726027e43a847fdb81fac7c64cec9a2";
const OLDER = "run_0c1d2e3f43a847fdb81fac7c64cec9a2";
const zeroTokens: Alert = {
  id: "al_1", pattern: "zero_tokens", pattern_key: "zero_tokens", error_code: "zero_tokens", count: 4,
  detail: "the last failed with exception", created_at: AT as Alert["created_at"],
};
const repeated: Alert = {
  id: "al_2", pattern: "repeated_error", pattern_key: "repeated_error:x", error_code: "exception", count: 3,
  detail: "boom in the worker", created_at: AT as Alert["created_at"],
};

/** The controller's repeated-failure comment for a merge-check run, above its footer. */
export const REPEATED_MERGE_CHECK = repeatedFailureLines("merge-check", "exception", "").join("\n");

/** The failed item as the server reasons about it: triage failed twice the same way. */
const failedInput: WhyInput = {
  item: { stage: "NEW", blocked_on: "human", blocked_reason: "repeated_failure", close_reason: null },
  run: null, decision: null, pauses: {}, not_before: null, phases: { waiting_on: 0, waiting_on_number: null },
};
const why = { ...withAlarms(whyWaiting(failedInput), [alarmText(zeroTokens)]), ref_url: null };
export const failed = row(7, "repeated_failure", "Add the export button", {
  id: "wi_f726027e43a847fdb81fac7c64cec9a2", stage: "NEW", blocked_on: "human", blocked_reason: "repeated_failure", reason_code: why.reason_code, why,
});

Object.assign(overview, {
  system_actions: [zeroTokens, repeated].map((a) => ({
    code: "alarm", text: alarmFullText(a), command: alarmCommand(a), until: AT, work_item_id: null, pattern: a.pattern, error_code: a.error_code,
  })),
});
items.items.push(failed);
RESPONSES[`/api/v1/items/${failed.id}`] = {
  ...detail,
  item: { ...detail.item, ...failed, restart_count: 2, why },
  runs: [
    { id: OLDER, kind: "triage", status: "failed", attempt: 1, started_at: AT, finished_at: AT, created_at: AT, tokens: 0, error: { code: "exception", detail: "boom in the worker" } },
    { id: RUN, kind: "triage", status: "failed", attempt: 2, started_at: AT, finished_at: AT, created_at: AT, tokens: 0, error: { code: "exception", detail: "boom in the worker" } },
  ],
  timeline: [
    { version: 1, at: AT, actor: { kind: "user", id: "github:1" }, reason: "intake", changes: { stage: { from: "null", to: '"NEW"' } }, detail: null },
    {
      version: 2, at: AT, actor: { kind: "system", id: "system" }, reason: "repeated_failure",
      changes: { blocked_on: { from: '"none"', to: '"human"' }, blocked_reason: { from: "null", to: '"repeated_failure"' }, restart_count: { from: "1", to: "2" } }, detail: null,
    },
  ],
  thread: [
    {
      seq: 1, at: AT, kind: "run-failed", author: "factory", role: "factory", channel: "github_issue", anchor: "msg-1",
      // The comment as the controller writes it (retry.ts) for a merge-check run that failed twice the same way (issue
      // #810): the run by its label, the failure in words, its code under Details.
      body: REPEATED_MERGE_CHECK,
    },
  ],
};

export { mount };
