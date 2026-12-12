import { describe, expect, it } from "vitest";
import { baseMoveKeeps } from "../src/controller/units/merge-queue/base-move.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import type { Sandbox } from "../src/shared/sandbox.js";
import { git } from "./helpers/git-fixture.js";
import { CFG, branch } from "./helpers/test-selection-fixture.js";
import { tempDir } from "./helpers/temp-dir.js";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The merge queue's base-move rule (design 10-event-driven): a passed entry keeps its check when the base moved only
// where the entry's tests do not reach, by git and the test graph alone. Real git over the test-selection fixture:
// the branch `work` changes src/other.ts (its tests: tests/other.test.ts and the always-run list), then main moves.

const OWN = { "src/other.ts": "export const other = 2;\n" };
const CHECKED = { full: false, files: ["tests/other.test.ts", "tests/arch/", "tests/always.test.ts"] };

/** A fixture repo whose `work` branch made `own` and whose main then moved by `moved` (null deletes); the sandbox reading it. */
function world(moved: Record<string, string | null>, own: Record<string, string> = OWN) {
  const b = branch(own);
  git(b.root, "checkout", "--quiet", "main");
  for (const [path, text] of Object.entries(moved)) {
    if (text === null) rmSync(join(b.root, path));
    else {
      mkdirSync(dirname(join(b.root, path)), { recursive: true });
      writeFileSync(join(b.root, path), text);
    }
  }
  git(b.root, "add", "-A");
  git(b.root, "commit", "--quiet", "--allow-empty", "-m", "base moves");
  const sandbox = new NoOpSandbox(tempDir("sf-base-move-"), undefined, undefined, { local: true });
  const spec = {
    d: { sandbox: sandbox as Sandbox }, repo: b.root, base_branch: "main", selection: CFG, base_sha: b.base,
    tip: git(b.root, "rev-parse", "main"), head: git(b.root, "rev-parse", "work"), checked: CHECKED as { full: boolean; files: readonly string[] } | null,
  };
  return { b, sandbox, spec };
}

describe("baseMoveKeeps", () => {
  it("keeps the check when the base moved only in files outside the entry's reach", async () => {
    for (const moved of [{ "docs/notes.md": "more notes\n" }, { "web/src/views/calendar.tsx": "export const Calendar = () => 1;\n" }, { "tests/lonely.test.ts": "it.todo('x');\n" }]) {
      expect(await baseMoveKeeps(world(moved).spec)).toEqual({ keep: true });
    }
  });

  it("re-checks when the new base changes a file the entry's tests reach", async () => {
    const w = world({ "web/src/views/calendar.tsx": "export const Calendar = () => 1;\n" });
    const d = await baseMoveKeeps({ ...w.spec, checked: { full: false, files: [...CHECKED.files, "tests/calendar.test.tsx"] } });
    expect(d).toEqual({ keep: false, why: "the new base changes a file that tests/calendar.test.tsx reaches" });
    const test = world({ "tests/other.test.ts": "it.todo('x');\n" });
    expect(await baseMoveKeeps(test.spec)).toMatchObject({ keep: false });
  });

  it("re-checks when the new base changes a hub, a full-list file or an always-run file", async () => {
    const cases: [Record<string, string>, string][] = [
      [{ "src/hub.ts": "export const hub = 2;\n" }, "full: hub file src/hub.ts changed"],
      [{ "package.json": '{"a":1}\n' }, "full: global file package.json changed (full list: package.json)"],
      [{ "tests/always.test.ts": "it.todo('x');\n" }, "always-run file tests/always.test.ts changed"],
      [{ "tests/arch/a.test.ts": "it.todo('x');\n" }, "always-run file tests/arch/a.test.ts changed"],
    ];
    for (const [moved, why] of cases) expect(await baseMoveKeeps(world(moved).spec)).toEqual({ keep: false, why });
  });

  it("re-checks when the new base and the branch changed the same file", async () => {
    const d = await baseMoveKeeps(world({ "src/other.ts": "export const other = 3;\n" }).spec);
    expect(d).toEqual({ keep: false, why: "the branch and the new base both changed src/other.ts" });
  });

  it("re-checks when the check recorded no test files, or ran the whole command", async () => {
    const w = world({ "docs/notes.md": "more notes\n" });
    expect(await baseMoveKeeps({ ...w.spec, checked: null })).toMatchObject({ keep: false });
    expect(await baseMoveKeeps({ ...w.spec, checked: { full: true, files: [] } })).toMatchObject({ keep: false });
    expect(await baseMoveKeeps({ ...w.spec, selection: undefined })).toMatchObject({ keep: false });
  });

  it("re-checks when the graph or git cannot be read", async () => {
    const w = world({ "docs/notes.md": "more notes\n" });
    // No tree read on the sandbox, a tree read that throws, a tree at another commit, an unknown tip or head.
    const noTree = Object.create(w.sandbox, { localTreeGit: { value: undefined } }) as Sandbox;
    expect(await baseMoveKeeps({ ...w.spec, d: { sandbox: noTree } })).toMatchObject({ keep: false });
    const throws = Object.create(w.sandbox, { localTreeGit: { value: async () => { throw new Error("unreadable"); } } }) as Sandbox;
    expect(await baseMoveKeeps({ ...w.spec, d: { sandbox: throws } })).toMatchObject({ keep: false, why: expect.stringContaining("unreadable") });
    const other = Object.create(w.sandbox, { localTreeGit: { value: async () => ({ commit: w.b.base, git: async () => "" }) } }) as Sandbox;
    expect(await baseMoveKeeps({ ...w.spec, d: { sandbox: other } })).toMatchObject({ keep: false });
    const unknown = "0".repeat(40);
    expect(await baseMoveKeeps({ ...w.spec, tip: unknown })).toMatchObject({ keep: false });
    expect(await baseMoveKeeps({ ...w.spec, head: unknown })).toMatchObject({ keep: false });
    expect(await baseMoveKeeps({ ...w.spec, repo: tempDir("sf-no-repo-") })).toMatchObject({ keep: false });
  });

  it("the tree read runs only ls-files and grep, over the tree of the branch", async () => {
    const w = world({});
    const tree = (await w.sandbox.localTreeGit({ repo: w.b.root, ref: "main" }))!;
    expect(tree.commit).toBe(w.spec.tip);
    expect((await tree.git(["ls-files", "-z"])).split("\0")).toContain("src/hub.ts");
    expect(await tree.git(["grep", "-l", "-z", "-E", "export const hub", "--", "src/"])).toBe("src/hub.ts\0");
    await expect(tree.git(["diff", "HEAD"])).rejects.toThrow(/only ls-files and grep/);
    await expect(tree.git(["grep", "--open-files-in-pager=sh", "x", "--", "src/"])).rejects.toThrow(/flags/);
    expect(await w.sandbox.localTreeGit({ repo: w.b.root, ref: "nope" })).toBeNull();
  });
});
