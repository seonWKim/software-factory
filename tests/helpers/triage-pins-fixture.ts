import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import { type PinGit, pinTests } from "../../src/worker/triage-pins.js";
import { GIT_ENV, git } from "./git-fixture.js";
import { triageSpec } from "./fakes/config.js";

// Shared by the triage pin-rule test files (triage-pins-import-graph, -list-rule, -replay). Importing this file removes
// each checkout a test made once that test ends. It also holds the replay's frozen data (WI_1EBDCEDE_BASE,
// WI_1EBDCEDE_SPEC), moved here unchanged from triage-pins-replay.test.ts so the pin rules, which read a test file's
// quoted strings and imports, stop adding that test to other items' allowed paths (issue #1030). The spec first named a
// new triage-pins-replay-fixture.ts; the approved spec keeps this existing helper instead, so no test file is added.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A git checkout whose index holds `files` (triage reads the index: `git grep --cached`, `git show :path`). */
export function baseCheckout(files: Record<string, string>): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "sf-pins-")));
  dirs.push(repo);
  git(repo, "init", "--quiet", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  return repo;
}

/** Real git in `repo`, as `Worker.gitRaw` runs it in the triage run folder. */
export const gitIn = (repo: string): PinGit => async (args) => {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: GIT_ENV });
  return { exit_code: r.status ?? 128, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/** The pinned tests of an answer changing `files_to_change`, on a base holding `files`. */
export async function pinned(files: Record<string, string>, files_to_change: string[]): Promise<unknown> {
  const out = (await pinTests({ ...triageSpec, files_to_change }, gitIn(baseCheckout(files)))) as { pinned_tests?: unknown };
  return out.pinned_tests;
}

// The base wi_1ebdcede was triaged on, cut to the lines the pin rules read (frozen here, so later edits to these files
// in the repository do not change the replay).
export const WI_1EBDCEDE_BASE: Record<string, string> = {
  "src/api/unregistered.ts": [
    "/** Every /api/v1 path with no declared capability yet (design 09-api-registry). */",
    "export const UNREGISTERED: readonly string[] = [",
    '  "/api/v1/tasks/:param", "/api/v1/tasks/build", "/api/v1/tasks/create", "/api/v1/tasks/done", "/api/v1/workers",',
    "];",
    "export const CEILING = 72;",
    "",
  ].join("\n"),
  "src/api/capabilities/tasks.ts": [
    'import { declare, type Declared } from "../registry.js";',
    "export const TASKS: readonly Declared[] = [",
    '  declare({ name: "tasks.list", path: "/api/v1/tasks" }),',
    "];",
    "",
  ].join("\n"),
  "src/api/registry.ts": "export const declare = (d: unknown) => d;\nexport const buildRegistry = (d: unknown) => d;\n",
  "src/api/index.ts": [
    'import { buildRegistry } from "./registry.js";',
    'import { ITEMS } from "./capabilities/items.js";',
    'import { TASKS } from "./capabilities/tasks.js";',
    "export const DECLARATIONS = [...ITEMS, ...TASKS];",
    "export const REGISTRY = buildRegistry(DECLARATIONS);",
    "",
  ].join("\n"),
  "src/api/capabilities/items.ts": "export const ITEMS = [];\n",
  "src/ui/tasks-api.ts": 'export function taskRoutes() { return "tasks"; }\n',
  "src/shared/command-table.ts": 'export const COMMAND_TABLE = [{ name: "task create" }];\n',
  "tests/api-feature-map.test.ts": [
    'import { buildRegistry, declare } from "../src/api/registry.js";',
    'import { UNREGISTERED } from "../src/api/unregistered.js";',
    'it("counts an area\'s undeclared paths", () => {',
    '  expect(area.undeclared).toBe(UNREGISTERED.filter((p) => p.startsWith("/api/v1/tasks/")).length);',
    "});",
    "",
  ].join("\n"),
  "tests/command-table-registry.test.ts": [
    'import { COMMAND_TABLE, SENTENCE_FORM } from "../src/shared/command-table.js";',
    'import { REGISTRY } from "../src/api/index.js";',
    "const NO_CAPABILITY: readonly string[] = [",
    '  "task create", "task done", "task reopen", "task edit", "task delete", "task sub", "task build", "task list", "task project",',
    "];",
    'it("names every command with no capability", () => expect(missing(REGISTRY)).toEqual(NO_CAPABILITY));',
    "",
  ].join("\n"),
  // Imports the registry but declares no list: the barrel rule leaves it out.
  "tests/api-registry.test.ts": 'import { REGISTRY } from "../src/api/index.js";\nit("builds", () => expect(REGISTRY).toBeTruthy());\n',
  "tests/unrelated.test.ts": 'import { other } from "../src/core/other.js";\nit("x", () => expect(other()).toBe(1));\n',
};

// wi_1ebdcede's spec as triage wrote it (2026-11-29), cut to the fields the pin rules read: code in backticks, no double quotes.
export const WI_1EBDCEDE_SPEC = {
  ...triageSpec,
  problem: "The seven task write commands (`task done`, `task reopen`, `task edit`, `task delete`, `task sub`, `task build`, `task project`) have no API capability; their routes are hand-written in `src/ui/tasks-api.ts` and listed in `UNREGISTERED`.",
  done_criteria: ["Each task write command calls a declared capability."],
  done_checks: [{ line: "Each task write command calls a declared capability.", test_file: "tests/api-tasks-writes.test.ts", new: true }],
  desired_output: "Capabilities in `src/api/capabilities/tasks.ts`; the routes leave `UNREGISTERED` and its ceiling drops.",
  allowed_paths: ["src/api/capabilities/tasks.ts", "src/api/unregistered.ts", "src/ui/tasks-api.ts", "tests/api-tasks-writes.test.ts", "docs/design/09-api-registry.md"],
  files_to_change: ["src/api/capabilities/tasks.ts", "src/api/unregistered.ts", "src/ui/tasks-api.ts", "tests/api-tasks-writes.test.ts", "docs/design/09-api-registry.md"],
};
