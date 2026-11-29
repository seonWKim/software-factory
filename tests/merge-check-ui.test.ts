// The merge-check run's UI check and its failing-check output (fake sandbox).

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EgressScanner } from "../src/interfaces/egress-scanner.js";
import { config } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";
import { issue, system } from "./helpers/store.js";
import { git, setup } from "./helpers/merge-record.js";

// The UI check at merge (design §4, issue: run check:responsive at merge, not in the sandbox): a merge-check run whose
// merged result changes a path under `repo.ui_check.paths` runs `repo.ui_check.command` after the install command and
// the checks; one that does not, or with no `repo.ui_check`, runs nothing more.
describe("merge check run: the UI check (fake sandbox)", () => {
  const ui_check = { command: ["npm", "run", "check:responsive"], paths: ["web/", "src/ui/"] };

  /** `ui`: the UI check's reply in the merged checkout (the first) and in the base's (the second): an exit and output, or a throw. */
  type UiReply = { exit: number; out?: string } | "throw";
  async function mergeCheckRun(o: { ui_check?: typeof ui_check; check_tz?: string; changed: string[]; exits?: Record<string, number>; ui?: { merged: UiReply; base?: UiReply } }) {
    const repo = {
      ...config.repo, check_commands: [["npm", "run", "typecheck"], ["npm", "test"]], ...(o.ui_check ? { ui_check: o.ui_check } : {}), ...(o.check_tz ? { check_tz: o.check_tz } : {}),
    };
    const f = await pipeline({ config: { repo } });
    f.sandbox.changedFiles = o.changed;
    Object.assign(f.sandbox.exits, o.exits ?? {});
    const exec = f.sandbox.exec.bind(f.sandbox);
    const handles: string[] = [];
    const tz: [string, string | undefined][] = []; // each non-git command and the TZ it ran with
    f.sandbox.exec = async (h, cmd, eo) => {
      if (cmd[0] !== "git") tz.push([cmd.join(" "), eo.env?.TZ]);
      const r = await exec(h, cmd, eo);
      if (!handles.includes(h.id)) handles.push(h.id);
      if (!o.ui || cmd.join(" ") !== "npm run check:responsive") return r;
      const reply = handles.indexOf(h.id) === 0 ? o.ui.merged : (o.ui.base ?? { exit: 0 });
      if (reply === "throw") throw new Error("spawn npm ENOENT");
      return { ...r, exit_code: reply.exit, stdout: reply.out ?? "" };
    };
    const { item } = await f.store.createWorkItem(issue(7), system);
    const moved = await f.store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
      enqueue: { kind: "merge-check", idempotency_key: "mc-1", input: { merge_check: { base_ref: "main", branches: [`factory/${item.id}`] } } },
    });
    if (!moved.ok) throw new Error("setup");
    expect(await f.w1.tick()).toBe(true);
    const run = (await f.runs(moved.item, "merge-check"))[0]!;
    const diffs = f.sandbox.gitCalls.filter((c) => c.startsWith("diff --name-only") && !c.includes("--diff-filter=U"));
    const data = run.outcome?.status === "succeeded" ? run.outcome.data : {};
    return { commands: f.sandbox.commands, diffs, outcome: run.outcome, data, created: f.sandbox.created, gitCalls: f.sandbox.gitCalls, destroyed: f.sandbox.destroyed, tz };
  }

  it("with repo.check_tz, the install command, the checks, the UI check and its base rerun all run with TZ set to that zone", async () => {
    const r = await mergeCheckRun({ ui_check, check_tz: "UTC", changed: ["web/a.css"], ui: { merged: { exit: 1 } } });
    const all = ["npm ci", "npm run typecheck", "npm test", "npm run check:responsive", "npm ci", "npm run check:responsive"];
    expect(r.commands).toEqual(all);
    expect(r.tz.filter(([c]) => all.includes(c))).toEqual(all.map((c) => [c, "UTC"]));
  });

  it("with no repo.check_tz, no merge-check command gets a TZ variable and the result is unchanged", async () => {
    const r = await mergeCheckRun({ ui_check, changed: ["web/a.css"] });
    expect(r.commands).toEqual(["npm ci", "npm run typecheck", "npm test", "npm run check:responsive"]);
    expect(r.tz.every(([, zone]) => zone === undefined)).toBe(true);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
  });

  it("a merged result touching web/ runs the UI check after the install command and the checks", async () => {
    const r = await mergeCheckRun({ ui_check, changed: ["README.md", "web/src/App.tsx"] });
    expect(r.commands).toEqual(["npm ci", "npm run typecheck", "npm test", "npm run check:responsive"]);
    expect(r.diffs).toEqual([expect.stringMatching(/^diff --name-only -z --no-renames \S+ \S+$/)]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
  });

  it("a merged result touching src/ui/ runs it too", async () => {
    const r = await mergeCheckRun({ ui_check, changed: ["src/ui/page.ts"] });
    expect(r.commands.at(-1)).toBe("npm run check:responsive");
  });

  it("a merged result touching neither web/ nor src/ui/ does not run the UI check", async () => {
    const r = await mergeCheckRun({ ui_check, changed: ["src/core/policy.ts", "webby.md", "docs/web/x.md"] });
    expect(r.commands).toEqual(["npm ci", "npm run typecheck", "npm test"]);
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
  });

  it("with no repo.ui_check, no extra command runs and the changed files are not read", async () => {
    const r = await mergeCheckRun({ changed: ["web/src/App.tsx"] });
    expect(r.commands).toEqual(["npm ci", "npm run typecheck", "npm test"]);
    expect(r.diffs).toEqual([]);
  });

  it("a failing UI check runs once more on the base alone, in a fresh checkout at the base; a base that passes leaves the change's red result", async () => {
    const out = " FAIL  tests/ui.test.ts > page > layout\nlayout broken at 375px\n";
    const r = await mergeCheckRun({ ui_check, changed: ["web/a.css"], ui: { merged: { exit: 1, out } } });
    expect(r.commands).toEqual(["npm ci", "npm run typecheck", "npm test", "npm run check:responsive", "npm ci", "npm run check:responsive"]);
    expect(r.created.map((c) => [c.branch, c.base_ref])).toEqual([[null, "main"], [null, "main"]]);
    expect(r.gitCalls.filter((c) => c.includes("checkout --quiet --detach"))).toEqual([expect.stringMatching(/checkout --quiet --detach base$/)]);
    expect(r.destroyed).toBe(2);
    expect(r.outcome).toMatchObject({
      status: "succeeded",
      data: { result: "red", why: "checks", command: "npm run check:responsive", how: "exited 1", failing_tests: ["tests/ui.test.ts > page > layout"], output_tail: out },
    });
  });

  it("a UI check that fails on the base too is red with why base_red, the command and the base's output tail", async () => {
    const r = await mergeCheckRun({ ui_check, changed: ["web/a.css"], ui: { merged: { exit: 1, out: "merged\n" }, base: { exit: 1, out: "main is broken\n" } } });
    expect(r.outcome).toMatchObject({
      status: "succeeded", data: { result: "red", why: "base_red", command: "npm run check:responsive", how: "exited 1", output_tail: "main is broken\n", base_sha: "base" },
    });
  });

  it("a UI-check failure with no output keeps its reason as the tail: a command that could not run, or its exit", async () => {
    const thrown = await mergeCheckRun({ ui_check, changed: ["web/a.css"], ui: { merged: "throw" } });
    expect(thrown.data).toMatchObject({ result: "red", why: "checks", how: "could not run: spawn npm ENOENT", output_tail: "could not run: spawn npm ENOENT" });
    const silentExit = await mergeCheckRun({ ui_check, changed: ["web/a.css"], ui: { merged: { exit: 1 }, base: { exit: 2 } } });
    expect(silentExit.data).toMatchObject({ result: "red", why: "base_red", how: "exited 2", output_tail: "exited 2" });
  });

  it("a failing check stops the run before the UI check", async () => {
    const r = await mergeCheckRun({ ui_check, changed: ["web/a.css"], exits: { "npm test": 1 } });
    expect(r.commands).toEqual(["npm ci", "npm run typecheck", "npm test"]);
    expect(r.outcome).toMatchObject({ data: { result: "red", command: "npm test" } });
  });
});

// A failing check on the merged result names its failing tests (`file > name`, at most MAX_FAILING_TESTS, as the
// implement run parses them) and keeps the output tail (at most CHECK_TAIL_CHARS), scanned first: a flagged tail is
// withheld whole, the names are kept.
describe("merge check run: a failing check names its tests and keeps the output tail (fake sandbox)", () => {
  const fails = (n: number) => Array.from({ length: n }, (_, i) => ` FAIL  tests/t${i}.test.ts > suite > case ${i}`).join("\n");
  const printed = { "npm test": `${"x".repeat(3000)}\n${fails(12)}\n Test Files  12 failed\n` };

  async function failingRun(scanner?: EgressScanner) {
    const repo = { ...config.repo, check_commands: [["npm", "test"]] };
    const f = await pipeline({ config: { repo }, ...(scanner ? { scanner } : {}) });
    const exec = f.sandbox.exec.bind(f.sandbox);
    // `npm test` fails, and so does its one rerun on the failing files (`npm test -- tests/t0.test.ts ...`).
    f.sandbox.exec = async (h, cmd, eo) => {
      const r = await exec(h, cmd, eo);
      return cmd.slice(0, 2).join(" ") === "npm test" ? { ...r, exit_code: 1, stdout: printed["npm test"] } : r;
    };
    const { item } = await f.store.createWorkItem(issue(7), system);
    const moved = await f.store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
      enqueue: { kind: "merge-check", idempotency_key: "mc-1", input: { merge_check: { base_ref: "main", branches: [`factory/${item.id}`] } } },
    });
    if (!moved.ok) throw new Error("setup");
    expect(await f.w1.tick()).toBe(true);
    return (await f.runs(moved.item, "merge-check"))[0]!.outcome;
  }

  it("the red outcome holds the failing test names, at most 10, and the last 2000 characters of the output", async () => {
    const outcome = await failingRun();
    expect(outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", command: "npm test", how: "exited 1" } });
    const data = outcome?.status === "succeeded" ? outcome.data : {};
    expect(data.failing_tests).toEqual(Array.from({ length: 10 }, (_, i) => `tests/t${i}.test.ts > suite > case ${i}`));
    expect(typeof data.output_tail).toBe("string");
    expect((data.output_tail as string).length).toBe(2000);
    expect(data.output_tail).toContain("Test Files  12 failed");
  });

  it("a tail the egress scan flags is withheld whole; the names are kept", async () => {
    const flagTail: EgressScanner = {
      scan: async (channel, text) => (text.includes("Test Files") && !text.startsWith("{") ? { clean: false, findings: [{ rule: "test_leak", channel }] } : { clean: true }),
    };
    const outcome = await failingRun(flagTail);
    expect(outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", output_tail: null } });
    const data = outcome?.status === "succeeded" ? outcome.data : {};
    expect(data.failing_tests).toContain("tests/t0.test.ts > suite > case 0");
  });
});

// A failing check list whose output names failing test files reruns only those files once, with the same command
// (design §4). A passing rerun is green, listing the flaky tests, and the list goes on; a failing rerun, one that
// cannot start, or a failure naming no test file stays red with the first failure. The install command and the UI
