import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyNameCallers, importsName, MAX_NAME_CALLERS, nameCallers, PHASES_FEEDBACK_MARK, phasesFeedback } from "../src/core/name-callers.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { parseTriage } from "../src/shared/outputs.js";
import type { Sandbox } from "../src/shared/sandbox.js";
import { tempDir } from "./helpers/temp-dir.js";

// A fake sandbox with fixed grep output: the file list each name returns.
const fakeSandbox = (table: Record<string, string[]>): Pick<Sandbox, "grepLocalFiles"> => ({
  grepLocalFiles: async ({ name }) => table[name] ?? [],
});
async function importersOf(sbx: Pick<Sandbox, "grepLocalFiles">, names: string[]): Promise<Map<string, string[]>> {
  const m = new Map<string, string[]>();
  for (const name of names) m.set(name, (await sbx.grepLocalFiles!({ repo: "r", ref: "main", path: "src/", name })) ?? []);
  return m;
}
const answer = (changed_names: string[]) => ({ allowed_paths: ["src/core/a.ts"], files_to_change: ["src/core/a.ts"], changed_names });
const files = (n: number) => Array.from({ length: n }, (_, i) => `src/use/u${String(i).padStart(2, "0")}.ts`);

describe("name callers", () => {
  it("lists exactly the 3 importers of a changed name", async () => {
    const importers = await importersOf(fakeSandbox({ parse: files(3) }), ["parse"]);
    const r = applyNameCallers(answer(["parse"]), importers);
    expect((r.answer as { allowed_paths: string[] }).allowed_paths).toEqual(["src/core/a.ts", ...files(3)]);
    expect(r.added.map((a) => a.path)).toEqual(files(3));
    expect(r.over).toEqual([]);
  });

  it("adds no importer path over the cap and returns the count", async () => {
    const importers = await importersOf(fakeSandbox({ parse: files(MAX_NAME_CALLERS + 1) }), ["parse"]);
    const r = applyNameCallers(answer(["parse"]), importers);
    expect((r.answer as { allowed_paths: string[] }).allowed_paths).toEqual(["src/core/a.ts"]);
    expect(r.over).toEqual([{ name: "parse", count: MAX_NAME_CALLERS + 1 }]);
    const text = phasesFeedback(r.over);
    expect(text.startsWith(PHASES_FEEDBACK_MARK)).toBe(true);
    expect(text).toContain("11 importer files");
    expect(text).toContain("the cap is 10");
  });

  it("allows exactly the cap", () => {
    expect(nameCallers(["n"], new Map([["n", files(MAX_NAME_CALLERS)]])).paths).toHaveLength(MAX_NAME_CALLERS);
  });

  it("adds only src/ importer files, never the defining file or a module folder", () => {
    const r = nameCallers(["n"], new Map([["n", ["src/core/a.ts", "tests/x.test.ts", "src/b.ts"]]]), ["src/core/a.ts"]);
    expect(r.paths).toEqual(["src/b.ts"]);
  });

  it("adds no paths for a spec that changes no name", () => {
    const a = answer([]);
    expect(applyNameCallers(a, new Map())).toEqual({ answer: a, added: [], over: [] });
    const b = { allowed_paths: ["x"], files_to_change: ["x"] };
    expect(applyNameCallers(b, new Map()).answer).toBe(b);
  });

  it("parseTriage keeps changed_names and rejects a bad one", () => {
    const base = {
      in_short: "s", problem: "p", done_criteria: ["d"], desired_output: "o", in_scope: [], out_of_scope: [], allowed_paths: ["src/a.ts"],
      files_to_change: ["src/a.ts"], tier: 2, tier_reason: "r", estimated_lines: 10, estimated_files: 1, done_checks: [],
    };
    const ok = parseTriage({ ...base, changed_names: ["parse"] });
    if (ok.ok) expect(ok.value.changed_names).toEqual(["parse"]);
    expect(parseTriage({ ...base, changed_names: ["not a name"] }).ok).toBe(false);
  });
});

describe("NoOpSandbox.grepLocalFiles", { timeout: 30_000 }, () => {
  it("finds the files that hold the name as a word, on the base branch", async () => {
    const repo = tempDir("sf-grep-");
    const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    const put = (p: string, text: string) => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text); };
    g("init", "--quiet", "-b", "main");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "t");
    put("src/def.ts", "export function parse(a: string) { return a; }\n");
    put("src/one.ts", 'import { parse } from "./def.js";\n');
    put("src/two.ts", 'import type { Other, parse } from "./def.js";\n');
    put("src/three.ts", 'import {\n  x,\n  parse as p,\n} from "./def.js";\n');
    put("src/ns.ts", 'import * as def from "./def.js";\ndef.parse("a");\n');
    put("src/mention.ts", '// parse is described here\nconst parse = 1;\n');
    put("src/reexport.ts", 'export { parse } from "./def.js";\n');
    put("tests/t.test.ts", 'import { parse } from "../src/def.js";\n');
    g("add", ".");
    g("commit", "--quiet", "-m", "init");
    put("src/late.ts", 'import { parse } from "./def.js";\n'); // not committed: the base branch objects only
    const sbx = new NoOpSandbox(join(repo, "wt"));
    expect(await sbx.grepLocalFiles({ repo, ref: "main", path: "src/", name: "parse" })).toEqual(["src/mention.ts", "src/ns.ts", "src/reexport.ts", "src/three.ts", "src/two.ts", "src/def.ts", "src/one.ts"].sort());
    // The import statements of those files decide: a namespace import, a re-export and a mention do not count.
    const texts = Object.fromEntries(["one", "two", "three", "ns", "mention", "reexport"].map((n) => [n, readFileSync(join(repo, `src/${n}.ts`), "utf8")]));
    expect(Object.keys(texts).filter((n) => importsName(texts[n]!, "parse")).sort()).toEqual(["one", "three", "two"]);
    expect(await sbx.grepLocalFiles({ repo, ref: "main", path: "src/", name: "absent" })).toEqual([]);
    expect(await sbx.grepLocalFiles({ repo, ref: "nope", path: "src/", name: "parse" })).toBeNull();
  });
});
