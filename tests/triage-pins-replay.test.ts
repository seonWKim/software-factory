import { describe, expect, it } from "vitest";
import type { AgentRunResult } from "../src/shared/agent-runner.js";
import { parseTriage } from "../src/shared/outputs.js";
import { quotedStrings } from "../src/worker/triage-pins.js";
import type { Run, WorkItem } from "../src/shared/types.js";
import type { Worker } from "../src/worker/runner.js";
import type { RunCall } from "../src/worker/run-kind.js";
import triage from "../src/worker/runs/triage/triage.run.js";
import { triageSpec } from "./helpers/fakes/config.js";
import { baseCheckout, gitIn } from "./helpers/triage-pins-fixture.js";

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
