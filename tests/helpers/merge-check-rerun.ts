// Shared setup for the merge-check rerun tests (fake sandbox).

import { expect } from "vitest";
import { config } from "./fakes/config.js";
import { pipeline } from "./harness.js";
import { issue, system } from "./store.js";
import { requestThenTick } from "./request-then-tick.js";

export const FAIL = " FAIL  tests/a.test.ts > suite > flaky\n FAIL  tests/b.test.ts > other > case\n";
export type Reply = { exit: number; out?: string } | "throw";

/**
 * Each command's replies by its argv joined with spaces, one per call in order (then exit 0). `selection`: the repo's
 * test selection, with `changed` the merged result's changed files and `graph` the import grep's output.
 */
export type Selecting = { config: { hubs: string[]; always: string[]; full: string[] }; changed: string[]; graph: string };
export async function rerunRun(replies: Record<string, Reply[]>, o: { ui?: true; selection?: Selecting; checks?: string[][]; full?: { tip: string | null; ui: boolean } } = {}) {
  const repo = {
    ...config.repo, check_commands: o.checks ?? [["npm", "test"], ["npm", "run", "lint"]],
    ...(o.ui ? { ui_check: { command: ["npm", "run", "check:responsive"], paths: ["web/"] } } : {}),
    ...(o.selection ? { test_selection: o.selection.config } : {}),
  };
  const f = await pipeline({ config: { repo } });
  f.sandbox.changedFiles = o.selection?.changed ?? ["web/a.css"];
  f.sandbox.markers = o.selection?.graph ?? "";
  const exec = f.sandbox.exec.bind(f.sandbox);
  f.sandbox.exec = async (h, cmd, eo) => {
    const r = await exec(h, cmd, eo);
    const reply = replies[cmd.join(" ")]?.shift();
    if (reply === "throw") throw new Error("spawn ENOENT");
    return reply === undefined ? r : { ...r, exit_code: reply.exit, stdout: reply.out ?? "" };
  };
  const { item } = await f.store.createWorkItem(issue(7), system);
  const moved = await f.store.transition({
    id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
    enqueue: {
      kind: "merge-check", idempotency_key: "mc-1",
      input: { merge_check: o.full ? { base_ref: "main", branches: [], full_suite: o.full } : { base_ref: "main", branches: [`factory/${item.id}`] } },
    },
  });
  if (!moved.ok) throw new Error("setup");
  expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true);
  const outcome = (await f.runs(moved.item, "merge-check"))[0]!.outcome;
  return { commands: f.sandbox.commands, gitCalls: f.sandbox.gitCalls, outcome, data: outcome?.status === "succeeded" ? outcome.data : {} };
}
