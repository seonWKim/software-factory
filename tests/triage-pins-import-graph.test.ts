import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRunResult } from "../src/interfaces/agent-runner.js";
import { parseTriage } from "../src/core/outputs.js";
import { MAX_PIN_TESTS, type PinGit, pinTests, quotedStrings } from "../src/core/triage-pins.js";
import type { Run, WorkItem } from "../src/core/types.js";
import type { Worker } from "../src/worker/runner.js";
import type { RunCall } from "../src/worker/run-kind.js";
import triage from "../src/worker/runs/triage/triage.run.js";
import { GIT_ENV, git } from "./helpers/git-fixture.js";
import { triageSpec } from "./helpers/fakes/config.js";

// Tests that pin a change beyond its quoted text (design 04-triage, 2026-11-30): the base tests that import a changed
// module, name one of its exported lists or counts, or import an index module that imports it and declare a list.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A git checkout whose index holds `files` (triage reads the index: `git grep --cached`, `git show :path`). */
function baseCheckout(files: Record<string, string>): string {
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
const gitIn = (repo: string): PinGit => async (args) => {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: GIT_ENV });
  return { exit_code: r.status ?? 128, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/** The triage run with an agent answering `output` and git on `repo`, as the worker runs it. */
async function runTriage(repo: string, output: unknown): Promise<Record<string, unknown>> {
  const run = gitIn(repo);
  const w = {
    d: { store: { listStateChanges: async () => [] } },
    gitRaw: async (_h: unknown, args: string[]) => run(args),
    withIndex: async (prompt: string) => prompt,
    agent: async () => ({ output, transcript: "t" }) as AgentRunResult,
  } as unknown as Worker;
  const item = { id: "wi_1", source: { link: "https://example.test/1" }, problem: "p", revision_count: 0, allowed_paths: [] } as unknown as WorkItem;
  const call = {
    run: { id: "run_1" } as Run, item, signal: new AbortController().signal, model: "cheap", handle: {},
    step: async (_id: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as RunCall;
  return ((await triage.execute(w, call)) as { spec: Record<string, unknown> }).spec;
}

// The base wi_1ebdcede was triaged on, cut to the lines the pin rules read (frozen here, so later edits to these files
// in the repository do not change the replay).
const WI_1EBDCEDE_BASE: Record<string, string> = {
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
  "src/core/command-table.ts": 'export const COMMAND_TABLE = [{ name: "task create" }];\n',
  "tests/api-feature-map.test.ts": [
    'import { buildRegistry, declare } from "../src/api/registry.js";',
    'import { UNREGISTERED } from "../src/api/unregistered.js";',
    'it("counts an area\'s undeclared paths", () => {',
    '  expect(area.undeclared).toBe(UNREGISTERED.filter((p) => p.startsWith("/api/v1/tasks/")).length);',
    "});",
    "",
  ].join("\n"),
  "tests/command-table-registry.test.ts": [
    'import { COMMAND_TABLE, SENTENCE_FORM } from "../src/core/command-table.js";',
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
const WI_1EBDCEDE_SPEC = {
  ...triageSpec,
  problem: "The seven task write commands (`task done`, `task reopen`, `task edit`, `task delete`, `task sub`, `task build`, `task project`) have no API capability; their routes are hand-written in `src/ui/tasks-api.ts` and listed in `UNREGISTERED`.",
  done_criteria: ["Each task write command calls a declared capability."],
  done_checks: [{ line: "Each task write command calls a declared capability.", test_file: "tests/api-tasks-writes.test.ts", new: true }],
  desired_output: "Capabilities in `src/api/capabilities/tasks.ts`; the routes leave `UNREGISTERED` and its ceiling drops.",
  allowed_paths: ["src/api/capabilities/tasks.ts", "src/api/unregistered.ts", "src/ui/tasks-api.ts", "tests/api-tasks-writes.test.ts", "docs/design/09-api-registry.md"],
  files_to_change: ["src/api/capabilities/tasks.ts", "src/api/unregistered.ts", "src/ui/tasks-api.ts", "tests/api-tasks-writes.test.ts", "docs/design/09-api-registry.md"],
};

describe("triage's replay of wi_1ebdcede's spec", () => {
  it("lists tests/api-feature-map.test.ts and tests/command-table-registry.test.ts in allowed_paths and files_to_change", async () => {
    const spec = await runTriage(baseCheckout(WI_1EBDCEDE_BASE), WI_1EBDCEDE_SPEC);
    for (const file of ["tests/api-feature-map.test.ts", "tests/command-table-registry.test.ts"]) {
      expect(spec.allowed_paths).toContain(file);
      expect(spec.files_to_change).toContain(file);
      expect(spec.pinned_tests).toContain(file);
    }
    expect(spec.pinned_tests).not.toContain("tests/api-registry.test.ts");
    expect(spec.pinned_tests).not.toContain("tests/unrelated.test.ts");
    // The stored answer reads again as a spec (parseTriage keeps pinned_tests, each in files_to_change).
    expect(parseTriage(spec)).toMatchObject({ ok: true });
  });

  it("the text rule alone finds neither: the spec quotes its code in backticks, so it has no double-quoted string to search", () => {
    expect(quotedStrings(WI_1EBDCEDE_SPEC)).toEqual([]);
  });
});

/** The pinned tests of an answer changing `files_to_change`, on a base holding `files`. */
async function pinned(files: Record<string, string>, files_to_change: string[]): Promise<unknown> {
  const out = (await pinTests({ ...triageSpec, files_to_change }, gitIn(baseCheckout(files)))) as { pinned_tests?: unknown };
  return out.pinned_tests;
}

describe("the import and list pin rules", () => {
  it("pins a test that imports a changed module, by any extension or depth, and not one that imports a module with a longer name", async () => {
    const out = await pinned({
      "src/core/label.ts": "export const label = 1;\n",
      "tests/label.test.ts": 'import { label } from "../src/core/label.js";\n',
      "tests/helpers/label-fake.ts": "import { label } from '../../src/core/label';\n",
      "tests/label-view.test.ts": 'import { view } from "../src/core/label-view.js";\n',
    }, ["src/core/label.ts"]);
    expect(out).toEqual(expect.arrayContaining(["tests/label.test.ts", "tests/helpers/label-fake.ts"]));
    expect(out).not.toContain("tests/label-view.test.ts");
  });

  it("pins a test that names an exported list or count of a changed module, though it imports it from elsewhere", async () => {
    const out = await pinned({
      "src/core/kinds.ts": 'export const WORKER_KINDS = [\n  "triage",\n];\nexport const KIND_CEILING = 9;\nexport const label = "x";\n',
      "src/core/settings.ts": 'export { WORKER_KINDS, KIND_CEILING } from "./kinds.js";\n',
      "tests/worker-kinds.test.ts": 'import { WORKER_KINDS } from "../src/core/settings.js";\nexpect(WORKER_KINDS).toEqual(["triage"]);\n',
      "tests/ceiling.test.ts": 'import { KIND_CEILING } from "../src/core/settings.js";\nexpect(n).toBeLessThanOrEqual(KIND_CEILING);\n',
      "tests/label.test.ts": 'import { label } from "../src/core/settings.js";\n',
    }, ["src/core/kinds.ts"]);
    expect(out).toEqual(expect.arrayContaining(["tests/worker-kinds.test.ts", "tests/ceiling.test.ts"]));
    expect(out).not.toContain("tests/label.test.ts");
  });

  it("pins a test that imports an index module importing the changed module and declares a list; not one that declares none", async () => {
    const out = await pinned({
      "src/api/index.ts": 'import { TASKS } from "./capabilities/tasks.js";\nexport const REGISTRY = [...TASKS];\n',
      "src/api/capabilities/tasks.ts": "export const TASKS = [];\n",
      "tests/commands.test.ts": 'import { REGISTRY } from "../src/api/index.js";\nconst NO_CAPABILITY = ["task done"];\n',
      "tests/registry.test.ts": 'import { REGISTRY } from "../src/api/index.js";\nconst n = REGISTRY.length;\n',
    }, ["src/api/capabilities/tasks.ts"]);
    expect(out).toContain("tests/commands.test.ts");
    expect(out).not.toContain("tests/registry.test.ts");
  });

  it("an index module that does not import the changed module pins nothing", async () => {
    const out = await pinned({
      "src/api/index.ts": 'import { ITEMS } from "./capabilities/items.js";\n',
      "src/api/capabilities/tasks.ts": "export const TASKS = [];\n",
      "tests/commands.test.ts": 'import { REGISTRY } from "../src/api/index.js";\nconst NO_CAPABILITY = ["task done"];\n',
    }, ["src/api/capabilities/tasks.ts"]);
    expect(out).toBeUndefined();
  });

  it("from a hub module (more importers than MAX_PIN_TESTS) pins only the importers that declare a list", async () => {
    const files: Record<string, string> = { "src/core/types.ts": "export type Id = string;\n" };
    for (let i = 0; i <= MAX_PIN_TESTS; i++) files[`tests/plain-${i}.test.ts`] = 'import type { Id } from "../src/core/types.js";\n';
    files["tests/listing.test.ts"] = 'import type { Id } from "../src/core/types.js";\nconst KINDS: readonly string[] = [\n  "a",\n];\n';
    const out = await pinned(files, ["src/core/types.ts"]);
    expect(out).toEqual(["tests/listing.test.ts"]);
  });

  it("an exported list named by more tests than MAX_PIN_TESTS pins only the naming tests that declare a list", async () => {
    const files: Record<string, string> = {
      "src/core/kinds.ts": 'export const WORKER_KINDS = [\n  "triage",\n];\n',
      "src/core/settings.ts": 'export { WORKER_KINDS } from "./kinds.js";\n',
    };
    for (let i = 0; i <= MAX_PIN_TESTS; i++) files[`tests/uses-${i}.test.ts`] = 'import { WORKER_KINDS } from "../src/core/settings.js";\nconst n = WORKER_KINDS.length;\n';
    files["tests/kinds-list.test.ts"] = 'import { WORKER_KINDS } from "../src/core/settings.js";\nconst EXPECTED: readonly string[] = [\n  "triage",\n];\nexpect(WORKER_KINDS).toEqual(EXPECTED);\n';
    const out = await pinned(files, ["src/core/kinds.ts"]);
    expect(out).toEqual(["tests/kinds-list.test.ts"]);
  });

  it("reads no module from a non-source path or a test file in files_to_change", async () => {
    const calls: string[][] = [];
    const answer = { ...triageSpec, files_to_change: ["docs/design/04-triage.md", "tests/x.test.ts"] };
    const out = await pinTests(answer, async (args) => { calls.push(args); return { exit_code: 1, stdout: "" }; });
    expect(out).toBe(answer);
    expect(calls).toEqual([]);
  });
});
