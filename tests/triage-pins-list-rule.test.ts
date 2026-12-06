import { describe, expect, it } from "vitest";
import { MAX_PIN_TESTS, MAX_PIN_TESTS_TOTAL, pinTests } from "../src/worker/triage-pins.js";
import { triageSpec } from "./helpers/fakes/config.js";
import { baseCheckout, gitIn, pinned } from "./helpers/triage-pins-fixture.js";

// The exported-list, index-module and hub-module pin rules (design 04-triage, 2026-11-30), and the total cap (2026-12-05).

describe("the import and list pin rules", () => {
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
    const files: Record<string, string> = { "src/shared/types.ts": "export type Id = string;\n" };
    for (let i = 0; i <= MAX_PIN_TESTS; i++) files[`tests/plain-${i}.test.ts`] = 'import type { Id } from "../src/shared/types.js";\n';
    files["tests/listing.test.ts"] = 'import type { Id } from "../src/shared/types.js";\nconst KINDS: readonly string[] = [\n  "a",\n];\n';
    const out = await pinned(files, ["src/shared/types.ts"]);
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
});

describe("the total cap on pinned tests (design 04-triage, 2026-12-05)", () => {
  it("a module with 11 exported lists, each named by MAX_PIN_TESTS tests, pins at most MAX_PIN_TESTS_TOTAL, the first lists' tests first, and counts the rest as skipped", async () => {
    const names = "ABCDEFGHIJK".split("").map((c) => `LIST_${c}`);
    const files: Record<string, string> = { "src/core/settings.ts": names.map((n) => `export const ${n} = [\n  "x",\n];\n`).join("") };
    const byList = names.map((n) => Array.from({ length: MAX_PIN_TESTS }, (_, i) => `tests/${n.toLowerCase()}-${i}.test.ts`));
    names.forEach((n, k) => { for (const f of byList[k]!) files[f] = `import { ${n} } from "../src/core/settings.js";\nconst n = ${n}.length;\n`; });
    const out = (await pinTests({ ...triageSpec, files_to_change: ["src/core/settings.ts"] }, gitIn(baseCheckout(files)))) as Record<string, unknown>;
    const pinnedTests = out.pinned_tests as string[];
    expect(pinnedTests.length).toBeLessThanOrEqual(MAX_PIN_TESTS_TOTAL);
    // The fixed order: the tests of the module's lists in the order it declares them, so the first lists' tests stay.
    expect(pinnedTests).toEqual(byList.flat().slice(0, pinnedTests.length));
    expect(out.pinned_skipped).toBe(byList.flat().length - pinnedTests.length);
    expect(out.files_to_change).not.toContain(byList.flat().at(-1));
    expect(out.allowed_paths).not.toContain(byList.flat().at(-1));
  });

  it("an answer under the cap has no pinned_skipped", async () => {
    const out = (await pinTests({ ...triageSpec, problem: `Rename "Fails on scope".` }, gitIn(baseCheckout({ "tests/a.test.ts": `"Fails on scope"` })))) as Record<string, unknown>;
    expect(out.pinned_tests).toEqual(["tests/a.test.ts"]);
    expect(out).not.toHaveProperty("pinned_skipped");
  });
});
