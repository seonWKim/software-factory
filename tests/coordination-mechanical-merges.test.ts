import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { RunKind } from "../src/shared/types.js";
import type { ExecResult } from "../src/shared/sandbox.js";
import { type FakeSandbox } from "./helpers/fakes/runner.js";
import { pipeline } from "./helpers/harness.js";
import { PROJECT_KEY } from "./helpers/store.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

/** One conflicted file's index stages: the common ancestor, the work branch (HEAD) and the merged-in base. */
interface Stages {
  ancestor: string;
  branch: string;
  base: string;
}

/**
 * Makes the fake sandbox answer the index and blob reads a mechanical merge makes (`ls-files -s`, `cat-file`,
 * `hash-object`, `update-index`).
 * `log` has every command in order, git and not; `index` is the merged text each written path got.
 */
function gitIndex(sandbox: FakeSandbox, o: { stages?: Record<string, Stages> }) {
  const blobs = new Map<string, string>();
  const index: Record<string, string> = {};
  const log: string[] = [];
  const blob = (text: string) => {
    const sha = createHash("sha1").update(text).digest("hex");
    blobs.set(sha, text);
    return sha;
  };
  const ok = (stdout = ""): ExecResult => ({ exit_code: 0, signal: null, stdout, stderr: "", timed_out: false });
  const exec = sandbox.exec.bind(sandbox);
  sandbox.exec = async (h, cmd, opts) => {
    log.push(cmd.join(" "));
    if (cmd[0] !== "git") return exec(h, cmd, opts);
    const a = cmd.slice(1);
    const line = a.join(" ");
    // The sync's merge runs with hooks off (`-c core.hooksPath=…`); it conflicts like any other merge.
    if (/^-c \S+ merge --no-ff /.test(line) && sandbox.mergeExit) return { ...ok(), exit_code: sandbox.mergeExit };
    if (line.startsWith("ls-files -s -z -- ")) {
      const path = a.at(-1)!;
      if (path in index) return ok(`100644 ${blob(index[path]!)} 0\t${path}\0`);
      const st = o.stages?.[path];
      if (st) return ok([[1, st.ancestor], [2, st.branch], [3, st.base]].map(([n, t]) => `100644 ${blob(t as string)} ${n}\t${path}\0`).join(""));
      return ok("");
    }
    if (a[0] === "cat-file") return ok(blobs.get(a[2]!) ?? "");
    if (a[0] === "hash-object") return ok(`${blob(opts.stdin ?? "")}\n`);
    if (a[0] === "update-index") {
      const [, sha, path] = a[2]!.split(",");
      index[path!] = blobs.get(sha!)!;
      return ok();
    }
    if (a[0] === "checkout-index") return ok();
    return exec(h, cmd, opts);
  };
  return { index, log };
}

/** Only appended lines on both sides: the base adds one History line, the branch another, at the same place. */
const APPENDED: Stages = {
  ancestor: "# Design\n\n## History\n\n- one\n",
  base: "# Design\n\n## History\n\n- one\n- from the base\n",
  branch: "# Design\n\n## History\n\n- one\n- from the branch\n",
};
const MERGED = "# Design\n\n## History\n\n- one\n- from the base\n- from the branch\n";

/**
 * The implement run merges the base before its builder starts (design §4): from then on the fake branch holds the
 * base, as the real one does, so the sync after the builder has nothing left to merge.
 */
async function mergedBeforeBuilder() {
  let f!: Awaited<ReturnType<typeof pipeline>>;
  f = await pipeline({ implement: () => { f.sandbox.ancestorExit = 0; return { output: { summary: "s", next_steps: "n" } }; } });
  return f;
}

describe("mechanical merges (design §5, issue #297)", () => {
  /** An item through triage, implement and review: PR 42 waits for a human merge. */
  async function withPr() {
    const f = await pipeline();
    const it = await f.submit();
    await f.step();
    expect(await f.item(it)).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    f.broker.calls.length = 0; // in place: the fake forge logs outbound's writes to this array
    const unmergeable = async () => {
      f.forge.queue.push({ kind: "change_unmergeable", change_ref: "42", head_branch: `factory/${it.id}`, head_sha: "h1", base_sha: "b1" });
      await f.controller.tickIntake();
    };
    return { ...f, it, unmergeable };
  }
  const outcome = async (f: Awaited<ReturnType<typeof withPr>>, kind: RunKind) => {
    const o = (await f.runs(f.it, kind)).at(-1)?.outcome;
    return o?.status === "succeeded" ? o.data : o;
  };

  it("an update whose conflict has only appended lines: merged in code, base lines first, no learned weight, no resolve run", async () => {
    const f = await withPr();
    f.sandbox.ancestorExit = 1;
    f.sandbox.mergeExit = 1;
    f.sandbox.conflicts = ["docs/design/05-coordination.md"];
    const g = gitIndex(f.sandbox, { stages: { "docs/design/05-coordination.md": APPENDED } });
    const record = vi.spyOn(f.store, "recordConflicts");
    await f.unmergeable();
    await f.step();
    expect(g.index["docs/design/05-coordination.md"]).toBe(MERGED);
    expect(record).not.toHaveBeenCalled();
    expect(await f.store.conflictCounts(PROJECT_KEY)).toEqual(new Map());
    expect(await outcome(f, "update")).toMatchObject({ result: "pushed" });
    expect(g.log.indexOf("npm test")).toBeGreaterThan(g.log.findIndex((l) => l.startsWith("git update-index")));
    expect(await f.runs(f.it, "resolve")).toEqual([]);
    expect(f.agentCalls("resolve")).toBe(0);
  });

  it("a conflict that changes a line on one side still records the conflict and starts the resolve run", async () => {
    const f = await withPr();
    f.sandbox.ancestorExit = 1;
    f.sandbox.mergeExit = 1;
    f.sandbox.conflicts = ["docs/design.md", "docs/design/05-coordination.md"];
    const g = gitIndex(f.sandbox, {
      stages: {
        "docs/design/05-coordination.md": APPENDED,
        // The branch rewrote a line the base kept: not appended lines only.
        "docs/design.md": { ancestor: "- a\n- b\n", base: "- a\n- b\n- c\n", branch: "- a\n- B\n" },
      },
    });
    await f.unmergeable();
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true);
    await f.controller.tickRuns();
    // All or nothing: the appendable file was not written either.
    expect(g.index).toEqual({});
    expect(await outcome(f, "update")).toMatchObject({ result: "conflict" });
    expect((await f.runs(f.it, "resolve")).map((r) => r.status)).toEqual(["queued"]);
    expect((await f.store.conflictCounts(PROJECT_KEY)).get("docs/design.md")).toBe(1);
  });

  it("a resolve run whose conflicts are only appended lines merges them in code: no agent step, the gates run, then the push", async () => {
    const f = await withPr();
    f.sandbox.ancestorExit = 1;
    f.sandbox.mergeExit = 1;
    f.sandbox.conflicts = ["docs/design.md"];
    const stages: Record<string, Stages> = { "docs/design.md": { ancestor: "- a\n", base: "- a\n- b\n", branch: "- A\n" } };
    const g = gitIndex(f.sandbox, { stages });
    await f.unmergeable();
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true);
    await f.controller.tickRuns();
    expect((await f.runs(f.it, "resolve")).map((r) => r.status)).toEqual(["queued"]);
    // By the time the resolve run merges, the branch's side only appends too.
    stages["docs/design.md"] = APPENDED;
    f.broker.calls.length = 0; // in place: the fake forge logs outbound's writes to this array
    const record = vi.spyOn(f.store, "recordConflicts");
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true);
    await f.controller.tickRuns();
    expect(g.index["docs/design.md"]).toBe(MERGED);
    expect(f.agentCalls("resolve")).toBe(0);
    expect(await outcome(f, "resolve")).toMatchObject({ result: "pushed", conflicts: ["docs/design.md"] });
    expect(g.log.indexOf("npm test")).toBeGreaterThan(g.log.findIndex((l) => l.startsWith("git update-index")));
    expect(f.broker.calls.map((c) => c.name)).toContain("forge.push_branch");
    // Only the update's conflict was recorded; the mechanical resolve recorded none.
    expect(record).not.toHaveBeenCalled();
  });

  it("the implement sync merges appended lines in code; the scope gate and the check list still run before the push", async () => {
    const f = await mergedBeforeBuilder();
    f.sandbox.ancestorExit = 1;
    f.sandbox.mergeExit = 1;
    f.sandbox.conflicts = ["docs/design.md"];
    f.sandbox.changedFiles = [".github/workflows/scope.yml", "docs/design.md"];
    const g = gitIndex(f.sandbox, { stages: { "docs/design.md": APPENDED } });
    const it = await f.submit();
    await f.step();
    expect(g.index["docs/design.md"]).toBe(MERGED);
    // One implement step: the conflict got no agent step of its own.
    expect(f.agentCalls("implement")).toBe(1);
    const written = g.log.findIndex((l) => l.startsWith("git update-index"));
    const scope = g.log.findIndex((l, i) => i > written && l.startsWith("git diff --name-only"));
    expect(scope).toBeGreaterThan(written);
    expect(g.log.indexOf("npm test", written)).toBeGreaterThan(written);
    expect(await f.item(it)).toMatchObject({ stage: "REVIEW", change_ref: "42" });
    expect(await f.store.conflictCounts(PROJECT_KEY)).toEqual(new Map());
  });

  it("a tree merged in code with a file outside allowed_paths is still stopped by the scope gate: nothing is pushed", async () => {
    const f = await mergedBeforeBuilder();
    f.sandbox.ancestorExit = 1;
    f.sandbox.mergeExit = 1;
    f.sandbox.conflicts = ["docs/design.md"];
    f.sandbox.changedFiles = [".github/workflows/scope.yml", "docs/design.md", "src/outside.ts"];
    gitIndex(f.sandbox, { stages: { "docs/design.md": APPENDED } });
    const it = await f.submit();
    await f.step();
    expect(f.broker.calls.map((c) => c.name)).not.toContain("forge.push_branch");
    const [run] = await f.runs(it, "implement");
    expect(run!.outcome).toMatchObject({ status: "failed" });
    expect(JSON.stringify(run!.outcome)).toContain("scope");
  });
});
