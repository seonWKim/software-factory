import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pipeline } from "./helpers/harness.js";

/** When set, the in-code merge of appended lines succeeds; otherwise the real one runs. */
const appendedOnly = vi.hoisted(() => ({ on: false }));
vi.mock("../src/worker/mechanical.js", async (original) => {
  const real = await original<typeof import("../src/worker/mechanical.js")>();
  return { ...real, mergeAppendedConflicts: (...a: Parameters<typeof real.mergeAppendedConflicts>) => appendedOnly.on ? Promise.resolve(true) : real.mergeAppendedConflicts(...a) };
});

// The implement run split by job (issue #751): the run kind and main flow stay in implement.run.ts; sync and
// conflicts, the pre-push checks and gates, and the diff, WIP and bundle handling each have their own file, so
// parallel items that change different parts of the run do not share one path.

const DIR = join(import.meta.dirname, "..", "src", "worker", "runs", "implement");
const read = (file: string) => readFileSync(join(DIR, file), "utf8");
const defines = (text: string, name: string) => new RegExp(`^(export )?(async function|function|const) ${name}\\b`, "m").test(text);

const SPLIT: Record<string, string[]> = {
  "implement-sync.ts": ["syncBase", "resolveStep", "commitSync", "restartMerge", "conflictStep", "mergeConflict"],
  "implement-checks.ts": [
    "checksBeforePush", "failsOnBase", "fixStep", "checksFailed", "checksEnv", "gateHooks", "cleanTree", "differs",
    "unmerged", "prePushGates", "scopeGateStep", "RATCHET_LISTS", "SHRINK_ENV",
  ],
  "implement-wip.ts": [
    "watchDiff", "branchDiff", "overBudget", "keepStopped", "commitWorktree", "pauseImplement", "saveRunBundle",
    "restoreWip", "preflight", "resumeWip", "checkoutClean", "keepWip",
  ],
};

describe("implement run split", () => {
  it("each moved function lives in its new file, and no longer in implement.run.ts", () => {
    const run = read("implement.run.ts");
    for (const [file, names] of Object.entries(SPLIT)) {
      const text = read(file);
      for (const name of names) {
        expect(defines(text, name), `${name} in ${file}`).toBe(true);
        expect(defines(run, name), `${name} still in implement.run.ts`).toBe(false);
      }
    }
  });

  it("implement.run.ts keeps the run kind, the main flow and the prompt context helpers", () => {
    const run = read("implement.run.ts");
    for (const name of ["implement", "prFeedback", "failedChecks", "previousContext"]) expect(defines(run, name), name).toBe(true);
    expect(run).toMatch(/^export default defineRunKind\(\{\n {2}name: "implement",\n {2}folder: true,/m);
    expect(run).toMatch(/^type AgentStep =/m);
  });

  it("no split file imports implement.run.ts, and each stays under the 600-line budget", () => {
    for (const file of ["implement.run.ts", ...Object.keys(SPLIT)]) {
      const text = read(file);
      if (file !== "implement.run.ts") expect(text, file).not.toMatch(/from\s+["']\.\/implement\.run\.js["']/);
      expect(text.split("\n").length, file).toBeLessThan(600);
    }
  });
});

describe("implement run: the base is merged before the builder starts", () => {
  const answer = { output: { summary: "s", next_steps: "n" } };
  /** Makes the hooks-off merge the factory runs conflict (the fake only honours `mergeExit` on a bare `merge`). */
  const conflicting = (f: Awaited<ReturnType<typeof pipeline>>, files: string[]) => {
    const exec = f.sandbox.exec.bind(f.sandbox);
    f.sandbox.exec = async (h, cmd, opts) => {
      const r = await exec(h, cmd, opts);
      return cmd[0] === "git" && cmd.slice(1).join(" ").startsWith("-c core.hooksPath=/dev/null merge --no-ff") ? { ...r, exit_code: 1 } : r;
    };
    f.sandbox.conflicts = files;
  };
  const mergeCalls = (f: Awaited<ReturnType<typeof pipeline>>) => f.sandbox.gitCalls.filter((c) => /(^| )merge --no-ff/.test(c));

  it("a clean merge (a base commit that adds a file under .claude/) is made before the builder, which is told not to merge again", async () => {
    const seen: { merges: number; prompt: string }[] = [];
    let f!: Awaited<ReturnType<typeof pipeline>>;
    f = await pipeline({ implement: (spec) => {
      seen.push({ merges: mergeCalls(f).length, prompt: spec.prompt });
      f.sandbox.ancestorExit = 0; // the base is in the branch from here on
      return answer;
    } });
    f.sandbox.ancestorExit = 1;
    const item = await f.submit();
    await f.step();
    expect(seen[0]!.merges).toBe(1);
    expect(seen[0]!.prompt).toContain("## The base is already merged");
    expect(seen[0]!.prompt).toMatch(/Do not run `git merge`/);
    expect(seen[0]!.prompt).not.toContain("conflicting files");
    expect((await f.runs(item, "implement")).map((r) => r.outcome)).not.toContainEqual(expect.objectContaining({ status: "needs_human" }));
    expect(f.runner.specs.find((s) => s.role === "implement")!.writable_paths).toEqual([]);
  });

  it("the merge commit is not the builder's commit: no commits after it still fails no_commits", async () => {
    let f!: Awaited<ReturnType<typeof pipeline>>;
    f = await pipeline({ implement: () => { f.sandbox.ancestorExit = 0; return answer; } });
    f.sandbox.ancestorExit = 1;
    f.sandbox.head = "mergecommit\n";
    f.sandbox.revLists = { "rev-list --reverse mergecommit..HEAD": [] };
    f.sandbox.commits = [];
    const item = await f.submit();
    await f.step();
    expect((await f.runs(item, "implement")).map((r) => r.outcome)).toContainEqual(expect.objectContaining({ error_code: "no_commits" }));
  });

  it("a conflict outside .claude/ is left to the builder, and the prompt lists only that file", async () => {
    let prompt = "";
    let f!: Awaited<ReturnType<typeof pipeline>>;
    f = await pipeline({ implement: (spec) => { prompt = spec.prompt; f.sandbox.ancestorExit = 0; return answer; } });
    f.sandbox.ancestorExit = 1;
    conflicting(f, ["src/a.ts"]);
    await f.submit();
    await f.step();
    expect(prompt).toContain("- `src/a.ts`");
    expect(prompt).toContain("Do not run `git merge`");
    expect(prompt.match(/^- `[^`]+`$/gm)).toEqual(["- `src/a.ts`"]);
  });

  it("a conflict of only appended lines is merged in code and committed: the builder is given no conflict", async () => {
    let prompt = "";
    let f!: Awaited<ReturnType<typeof pipeline>>;
    f = await pipeline({ implement: (spec) => { prompt = spec.prompt; f.sandbox.ancestorExit = 0; return answer; } });
    f.sandbox.ancestorExit = 1;
    conflicting(f, ["docs/design.md"]);
    appendedOnly.on = true;
    try {
      await f.submit();
      await f.step();
    } finally {
      appendedOnly.on = false;
    }
    expect(prompt).toContain("## The base is already merged");
    expect(prompt).not.toContain("conflicting files");
    expect(prompt).not.toContain("- `docs/design.md`");
  });

  it("a conflict inside .claude/ asks the owner and names the file; the builder does not run", async () => {
    let f!: Awaited<ReturnType<typeof pipeline>>;
    f = await pipeline();
    f.sandbox.ancestorExit = 1;
    conflicting(f, [".claude/agents/security-reviewer.md", "src/a.ts"]);
    const it = await f.submit();
    await f.step();
    expect(f.runner.specs.some((s) => s.role === "implement")).toBe(false);
    expect(f.sandbox.gitCalls.some((c) => /merge --abort/.test(c))).toBe(true);
    expect(await f.item(it)).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human" });
    const ask = JSON.stringify((await f.runs(it, "implement")).map((r) => r.outcome));
    expect(ask).toContain(".claude/agents/security-reviewer.md");
  });
});
