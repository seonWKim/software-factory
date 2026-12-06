import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, gitTemplate } from "./git-fixture.js";
import { DEFAULT_FULL } from "../../src/core/test-selection.js";

export const FILES: Record<string, string> = {
  "web/src/views/calendar.tsx": "export const Calendar = () => null;\n",
  // A non-hub file re-exporting the view: its importers are walked further.
  "web/src/views/index.ts": 'export * from "./calendar.js";\n',
  // A hub importing the view: neither picked nor walked, so tests/hubbed.test.ts is not reached through it.
  "src/hub.ts": 'import { Calendar } from "../web/src/views/calendar.js";\nexport const hub = Calendar;\n',
  "src/other.ts": "export const other = 1;\n",
  "tests/calendar.test.tsx": 'import { Calendar } from "../web/src/views/calendar.js";\n',
  "tests/views.test.ts": 'const views = await import("../web/src/views/index.js");\n',
  "tests/mocked.test.ts": 'vi.mock("../web/src/views/index.js");\n',
  "tests/actual.test.ts": 'const real = await vi.importActual<object>("../web/src/views/calendar.js");\n',
  "tests/required.test.ts": 'const m = require("../web/src/views/calendar.js");\n',
  "tests/side.test.ts": 'import "../web/src/views/calendar.js";\n',
  "tests/hubbed.test.ts": 'import { hub } from "../src/hub.js";\n',
  "tests/other.test.ts": 'import { other } from "../src/other.js";\n',
  // A specifier that names no tracked file is ignored.
  "tests/broken.test.ts": 'import { gone } from "./missing.js";\nimport { other } from "../src/other.js";\n',
  "tests/lonely.test.ts": "it.todo('nothing imported');\n",
  "tests/always.test.ts": "\n",
  "tests/arch/a.test.ts": "\n",
  // Type-only lines add no edge: changing the view never selects this test.
  "tests/typed.test.ts": 'import type { Calendar } from "../web/src/views/calendar.js";\nexport type { Calendar as C } from "../web/src/views/calendar.js";\n',
  // Helpers are walked like source files: a change to fixture.ts reaches its importers, directly or through outer.ts.
  "tests/helpers/fixture.ts": "export const f = 1;\n",
  "tests/helpers/outer.ts": 'import { f } from "./fixture.js";\nexport const o = f;\n',
  "tests/uses-fixture.test.ts": 'import { f } from "./helpers/fixture.js";\n',
  "tests/uses-outer.test.ts": 'import { o } from "./helpers/outer.js";\n',
  "tests/setup/root.ts": "export const r = 1;\n",
  "package.json": "{}\n",
  "package-lock.json": "{}\n",
  "vitest.config.ts": "export default {};\n",
  "tsconfig.json": "{}\n",
  "web/tsconfig.json": "{}\n",
  "docs/notes.md": "notes\n",
  // Reads by literal path (design §4, the read rule): the test reaches the file, or every file under the folder.
  "src/read/one.ts": "export const one = 1;\n",
  "src/units/a/a.unit.ts": 'export const a = { reason: "a" };\n',
  "src/units/b.unit.ts": 'export const b = { reason: "b" };\n',
  "tests/reads-one.test.ts": 'import { readFileSync } from "node:fs";\nconst text = readFileSync("src/read/one.ts", "utf8");\n',
  "tests/reads-units.test.ts": [
    'import { readFileSync, readdirSync } from "node:fs";',
    'import { join } from "node:path";',
    "function reasons() {",
    '  const dir = join(import.meta.dirname, "..", "src", "units");',
    "  const files = readdirSync(dir, { recursive: true });",
    '  return files.map((f) => readFileSync(join(dir, String(f)), "utf8"));',
    "}",
    "",
  ].join("\n"),
  "tests/reads-url.test.ts": 'const t = readFileSync(new URL("../src/read/one.ts", import.meta.url), "utf8");\n',
  // A variable path: no edge, as before.
  "tests/reads-variable.test.ts": 'const t = readFileSync(process.argv[2]!, "utf8");\nconst u = existsSync(somewhere);\n',
  // A helper that reads: walked like a helper, so its importer is selected.
  "tests/helpers/reader.ts": 'export const r = () => readFileSync(join("src", "read", "one.ts"), "utf8");\n',
  "tests/uses-reader.test.ts": 'import { r } from "./helpers/reader.js";\n',
  // A test reading a file outside the import graph (docs/): a change to that file alone selects it.
  "tests/reads-docs.test.ts": 'const d = readFileSync("docs/guide.md", "utf8");\n',
  "docs/guide.md": "guide\n",
};

export const CFG = { hubs: ["src/hub.ts"], always: ["tests/arch/", "tests/always.test.ts"], full: DEFAULT_FULL };

export const template = gitTemplate((root) => {
  git(root, "init", "--quiet", "-b", "main");
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "base");
});

/** A copy of the fixture on a branch that changes `paths` (appends a line; null deletes the file); its git reader and base. */
export function branch(paths: Record<string, string | null>) {
  const root = template.copy();
  const base = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "--quiet", "-b", "work");
  for (const [path, text] of Object.entries(paths)) {
    if (text === null) rmSync(join(root, path));
    else {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  }
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "change");
  // Untrimmed: `-z` output ends in NUL.
  const read = async (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  return { root, base, read };
}
