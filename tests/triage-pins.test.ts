import { describe, expect, it } from "vitest";
import type { AgentRunResult } from "../src/shared/agent-runner.js";
import { parseTriage } from "../src/shared/outputs.js";
import { renderSpec } from "../src/shared/spec-comment.js";
import { MAX_PIN_TESTS, MAX_PIN_TESTS_TOTAL, pinStrings, pinTests, quotedStrings, removedPins } from "../src/worker/triage-pins.js";
import type { Run, WorkItem } from "../src/shared/types.js";
import type { Worker } from "../src/worker/runner.js";
import type { RunCall } from "../src/worker/run-kind.js";
import triage from "../src/worker/runs/triage/triage.run.js";
import { triageSpec } from "./helpers/fakes/config.js";
import { baseCheckout, gitIn } from "./helpers/triage-pins-fixture.js";

// Tests that pin a change (design 04-triage, 2026-11-25): a spec's quoted strings name the base tests asserting them.

/** The base's tests/ files and their text, as the fake run folder's git sees them. */
const BASE: Record<string, string> = {
  "tests/scope-gate.test.ts": `expect(text).toContain("Fails on scope");`,
  "tests/item-page.test.ts": `expect(button).toBe("Approve the spec");`,
};

/** A fake worker whose agent answers `output` and whose git lists BASE (ls-files) and greps it (grep -F), recording each git call. */
function fakeWorker(output: unknown, base: Record<string, string> = BASE) {
  const git: string[][] = [];
  const w = {
    d: { store: { listStateChanges: async () => [] } },
    gitRaw: async (_h: unknown, args: string[]) => {
      git.push(args);
      const files = Object.keys(base);
      if (args[0] === "ls-files") return { exit_code: 0, stdout: files.map((f) => `${f}\0`).join(""), stderr: "" };
      const text = args[args.indexOf("-e") + 1]!;
      const hits = files.filter((f) => base[f]!.includes(text));
      return { exit_code: hits.length ? 0 : 1, stdout: hits.map((f) => `${f}\0`).join(""), stderr: "" };
    },
    withIndex: async (prompt: string) => prompt,
    agent: async () => ({ output, transcript: "t" }) as AgentRunResult,
  } as unknown as Worker;
  return { w, git };
}

async function runTriage(output: unknown, base?: Record<string, string>) {
  const { w, git } = fakeWorker(output, base);
  const item = { id: "wi_1", source: { link: "https://example.test/1" }, problem: "Rename.", revision_count: 0, allowed_paths: [] } as unknown as WorkItem;
  const call = {
    run: { id: "run_1" } as Run, item, signal: new AbortController().signal, model: "cheap", handle: {},
    step: async (_id: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as RunCall;
  const out = (await triage.execute(w, call)) as { spec: Record<string, unknown> };
  return { spec: out.spec, git };
}

const renaming = {
  ...triageSpec,
  problem: `The approve button says "Approve the spec"; it should say "Approve".`,
  desired_output: `The button reads "Approve now".`,
};

describe("quoted strings of a triage answer", () => {
  it("reads double-quoted strings of four or more characters from the problem, done criteria and desired output, once each", () => {
    const answer = {
      problem: `Rename "Old label" to "New label"; "abc" is too short.`,
      done_criteria: [`The page shows "New label".`, `Nothing shows "Old label" any more.`],
      desired_output: `A view with "Desired text".`,
      tier_reason: `"Not searched here"`,
      in_scope: [`"Nor here"`],
    };
    expect(quotedStrings(answer)).toEqual(["Old label", "New label", "Desired text"]);
  });

  it("pairs quotes in order when a short quoted string comes before a longer one", () => {
    const answer = { problem: `The tab "Run" becomes "Runs history" and "Fails on scope".` };
    expect(quotedStrings(answer)).toEqual(["Runs history", "Fails on scope"]);
  });

  it("reads none from an answer that is not an object", () => {
    expect(quotedStrings("text")).toEqual([]);
    expect(quotedStrings(null)).toEqual([]);
  });
});

describe("tests that pin a triage answer", () => {
  it("adds the base test asserting a renamed string to allowed_paths, files_to_change and pinned_tests", async () => {
    const { spec, git } = await runTriage(renaming);
    expect(spec.allowed_paths).toEqual([...triageSpec.allowed_paths, "tests/item-page.test.ts"]);
    expect(spec.files_to_change).toEqual([...triageSpec.files_to_change, "tests/item-page.test.ts"]);
    expect(spec.pinned_tests).toEqual(["tests/item-page.test.ts"]);
    // Each quoted string is one git grep of the base checkout's tests/ folder, as a fixed string.
    const greps = git.filter((a) => a[0] === "grep");
    for (const text of ["Approve the spec", "Approve", "Approve now"]) {
      expect(greps).toContainEqual(["grep", "--cached", "-l", "-z", "-F", "-e", text, "--", "tests"]);
    }
  });

  it("adds no test file when no quoted string matches a base test", async () => {
    const { spec } = await runTriage({ ...triageSpec, problem: `Rename "Nowhere text" to "Other text".` });
    expect(spec.allowed_paths).toEqual(triageSpec.allowed_paths);
    expect(spec.files_to_change).toEqual(triageSpec.files_to_change);
    expect(spec.pinned_tests).toBeUndefined();
  });

  it("does not search an answer that quotes nothing and changes no module", async () => {
    const calls: string[][] = [];
    const out = await pinTests(triageSpec, async (args) => { calls.push(args); return { exit_code: 0, stdout: "tests/x.test.ts\0" }; });
    expect(out).toBe(triageSpec);
    expect(calls).toEqual([]);
  });

  it("keeps a covered allowed path and an already listed file once", async () => {
    const answer = { ...triageSpec, problem: `Drop "Fails on scope".`, allowed_paths: ["tests/"], files_to_change: ["tests/scope-gate.test.ts"] };
    const out = (await pinTests(answer, async () => ({ exit_code: 0, stdout: "tests/scope-gate.test.ts\0" }))) as Record<string, unknown>;
    expect(out.allowed_paths).toEqual(["tests/"]);
    expect(out.files_to_change).toEqual(["tests/scope-gate.test.ts"]);
    expect(out.pinned_tests).toEqual(["tests/scope-gate.test.ts"]);
  });
});

describe("a quoted string many tests hold (design 04-triage, 2026-12-05)", () => {
  it("pins none of 30 base tests holding a quoted word, with no fallback to the ones that declare a list", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`tests/hub-${i}.test.ts`] = `const LISTED = [\n  "x",\n];\nexpect(text).toContain("listed");\n`;
    const out = (await pinTests({ ...triageSpec, problem: `Show each item "listed" in the page.` }, gitIn(baseCheckout(files)))) as Record<string, unknown>;
    expect(Object.keys(files).length).toBeGreaterThan(MAX_PIN_TESTS);
    expect(out.pinned_tests).toBeUndefined();
    expect(out.files_to_change).toEqual(triageSpec.files_to_change);
    expect(out.allowed_paths).toEqual(triageSpec.allowed_paths);
  });

  it("still pins both tests a quoted string matches when only two hold it", async () => {
    const out = (await pinTests({ ...triageSpec, problem: `Rename "Fails on scope".` }, gitIn(baseCheckout({
      "tests/a.test.ts": `expect(t).toContain("Fails on scope");`,
      "tests/b.test.ts": `expect(t).toBe("Fails on scope");`,
      "tests/c.test.ts": `expect(t).toBe("other");`,
    })))) as Record<string, unknown>;
    expect(out.pinned_tests).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
    expect(out.files_to_change).toEqual(expect.arrayContaining(["tests/a.test.ts", "tests/b.test.ts"]));
  });
});

describe("the total pin cap in a triage run (design 04-triage, 2026-12-05)", () => {
  it("keeps the number of tests the cap left out on the parsed answer as pinned_skipped", async () => {
    const words = ["First word", "Second word", "Third word", "Fourth word"];
    const base: Record<string, string> = { ...BASE };
    for (const word of words) for (let i = 0; i < MAX_PIN_TESTS; i++) base[`tests/${word.replace(" ", "-")}-${i}.test.ts`] = `"${word}"`;
    const { spec } = await runTriage({ ...triageSpec, problem: words.map((x) => `"${x}"`).join(" and ") }, base);
    const pinnedTests = spec.pinned_tests as string[];
    expect(pinnedTests.length).toBeLessThanOrEqual(MAX_PIN_TESTS_TOTAL);
    expect(spec.pinned_skipped).toBe(words.length * MAX_PIN_TESTS - pinnedTests.length);
  });
});

describe("the spec comment's tests that pin this", () => {
  it("lists each matching test file under a \"Tests that pin this\" heading", async () => {
    const { spec } = await runTriage(renaming);
    const parsed = parseTriage(spec); // the controller reads the stored answer again
    if (!parsed.ok) throw new Error(parsed.error);
    const text = renderSpec(parsed.value, 2);
    const at = text.indexOf("### Tests that pin this");
    expect(at).toBeGreaterThan(text.indexOf("### Files"));
    expect(text.slice(at)).toContain("- `tests/item-page.test.ts`");
  });

  it("has no such heading when no test pins the spec", () => {
    const parsed = parseTriage(triageSpec);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(renderSpec(parsed.value, 2)).not.toContain("Tests that pin this");
  });

  it("refuses a pinned test that files_to_change does not list", () => {
    expect(parseTriage({ ...triageSpec, pinned_tests: ["tests/other.test.ts"] })).toMatchObject({ ok: false, error: expect.stringContaining("pinned_tests") });
  });
});

describe("pinStrings and removedPins (the checks grant shares the pin rule, design 04-pre-push-gates)", () => {
  it("pinStrings gives each double-quoted string of four or more characters once, in order", () => {
    expect(pinStrings(`a("Fails on scope") b("ok") c('Single quoted') d("Fails on scope") e("Approve")`)).toEqual(["Fails on scope", "Approve"]);
  });

  it("removedPins gives the text's pin strings a removed diff line contains; added and header lines do not count", () => {
    const text = `expect(a).toBe("Fails on scope"); expect(b).toBe("Kept label");`;
    const diff = ["--- a/src/x.ts", "+++ b/src/x.ts", "@@ -1 +1 @@", '-  label: "Fails on scope now",', '+  label: "Kept label",'].join("\n");
    expect(removedPins(text, diff)).toEqual(["Fails on scope"]);
    expect(removedPins(text, ["--- a/Kept label", "+Fails on scope"].join("\n"))).toEqual([]);
    expect(removedPins(`expect(a).toBe("ok");`, "-ok ok")).toEqual([]);
  });
});
