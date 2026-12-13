import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { baseMoveKeeps } from "../src/controller/units/merge-queue/base-move.js";
import { reachedTests, selectTests } from "../src/core/test-selection.js";
import type { TrustedGit } from "../src/shared/pre-push.js";
import type { Sandbox } from "../src/shared/sandbox.js";

// The read rule for a test whose read calls name only variables (design 04-pre-push-tests, 2026-12-13): it reads what
// its string literals name, or may read anything.

const SWEEP = "tests/cli-no-root-import.test.ts";
const ANY = "tests/reads-variable.test.ts";
const CFG = { hubs: [], always: ["tests/arch/"], full: [] };

const FILES: Record<string, string> = {
  "src/cli/handlers/session/session.command.ts": "export const s = 1;\n",
  "src/cli/support.ts": "export const x = 1;\n",
  "src/client.ts": "export const c = 1;\n",
  "src/other.ts": "export const other = 1;\n",
  "docs/notes.md": "notes\n",
  "tests/arch/a.test.ts": "\n",
  "tests/other.test.ts": 'import { other } from "../src/other.js";\n',
  [SWEEP]: readFileSync("tests/cli-no-root-import.test.ts", "utf8"),
  [ANY]: 'const t = readFileSync(process.argv[2]!, "utf8");\n',
};

/** A fake git over `files`: the changed paths, the tracked paths, and grep by the pattern given. */
function fakeGit(files: Record<string, string>, changed: readonly string[]): TrustedGit {
  return async (args) => {
    if (args[0] === "diff") return changed.map((p) => `${p}\0`).join("");
    if (args[0] === "ls-files") return Object.keys(files).map((p) => `${p}\0`).join("");
    const pattern = new RegExp(args[args.indexOf("-E") + 1]!.replaceAll("[[:space:]]", "\\s"));
    const paths = args.slice(args.indexOf("--") + 1);
    const hits = Object.entries(files)
      .filter(([file]) => paths.some((p) => file === p || (p.endsWith("/") && file.startsWith(p))))
      .flatMap(([file, text]) => text.split("\n").filter((line) => pattern.test(line)).map((line) => [file, line] as const));
    return args.includes("-l") ? [...new Set(hits.map(([file]) => `${file}\0`))].join("") : hits.map(([file, line]) => `${file}\0${line}\n`).join("");
  };
}

async function pick(changed: string, files = FILES) {
  const s = await selectTests(fakeGit(files, [changed]), "base", CFG);
  if (s.full) throw new Error(s.reason);
  return s;
}

describe("a test whose read calls name only variables", () => {
  it("a change to any file under src/cli/ picks tests/cli-no-root-import.test.ts, naming the folder it reads", async () => {
    const s = await pick("src/cli/handlers/session/session.command.ts");
    expect(s.files).toContain(SWEEP);
    expect(s.reads).toEqual([{ test: SWEEP, path: "src/cli/" }]);
  });

  it("is not picked for a file none of its literals names, a folder name being no prefix of a file name", async () => {
    expect((await pick("src/client.ts")).files).not.toContain(SWEEP);
  });

  it("reads each file and folder its literals name, also after an apostrophe on the line", async () => {
    const files = { ...FILES, "tests/lists.test.ts": `const read = (p) => readFileSync(p);\nfor (const p of ["it's", "src/other.ts", 'docs']) read(p);\n` };
    expect((await pick("src/other.ts", files)).reads).toEqual([{ test: "tests/lists.test.ts", path: "src/other.ts" }]);
    expect((await pick("docs/notes.md", files)).reads).toEqual([{ test: "tests/lists.test.ts", path: "docs/" }]);
    expect((await pick("src/client.ts", files)).files).not.toContain("tests/lists.test.ts");
  });

  it("with no tracked literal it is always picked, once, and the reason counts it", async () => {
    const s = await pick("docs/notes.md");
    expect(s.files).toEqual([ANY, "tests/arch/"]);
    expect(s.reason).toBe("2 files, 0 reaching the 1 changed files, plus 1 always-run and 1 reading a path the scan cannot name");
    expect((await pick(ANY)).files).toEqual([ANY, "tests/arch/"]);
  });

  it("a test that only calls a function whose name ends like a read call is not always picked", async () => {
    const files = { ...FILES, "tests/named.test.ts": "const t = fakereadFile(name);\n" };
    expect((await pick("docs/notes.md", files)).files).toEqual([ANY, "tests/arch/"]);
  });

  it("a test with one read call that names a path is picked by that path only, whatever its other literals name", async () => {
    const files = { ...FILES, "tests/mixed.test.ts": 'readFileSync("docs/notes.md");\nreadFileSync(file);\nconst other = "src/other.ts";\n' };
    expect((await pick("docs/notes.md", files)).files).toContain("tests/mixed.test.ts");
    expect((await pick("src/other.ts", files)).files).not.toContain("tests/mixed.test.ts");
  });
});

describe("the merge queue's base-move rule", () => {
  it("keeps a passed check that ran an always-picked test: the test is in any_read, not among the tests the new base reaches", async () => {
    const entry = await pick("src/other.ts");
    expect(entry.files).toContain(ANY);
    const git = fakeGit(FILES, ["docs/notes.md"]);
    expect(await reachedTests(git, ["docs/notes.md"], CFG)).toEqual({ tests: [], reads: [], any_read: [ANY] });
    const sandbox = {
      localChangedFiles: async (o: { to: string }) => (o.to === "tip" ? ["docs/notes.md"] : ["src/other.ts"]),
      localBranch: async () => null,
      mergeCheck: async () => ({ mergeable: true }),
      localTreeGit: async () => ({ commit: "tip", git }),
    } as unknown as Sandbox;
    const spec = { d: { sandbox }, repo: "/repo", base_branch: "main", selection: CFG, base_sha: "base", tip: "tip", head: "head", checked: entry };
    expect(await baseMoveKeeps(spec)).toEqual({ keep: true });
  });
});
