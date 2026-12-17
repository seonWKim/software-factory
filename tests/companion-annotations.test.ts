import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyCompanions } from "../src/core/companions.js";
import { gatePathTouched } from "../src/core/improver.js";
import {
  type Annotation, annotationCompanions, annotationKinds, globMatches, isGlobToken, parseAnnotationLine, readAnnotations,
} from "../src/shared/companion-annotations.js";
import { parseTriage } from "../src/shared/outputs.js";
import { REPO_ROOT, answer } from "./helpers/classifier.js";

// Companion annotations (design 04-triage.md, 2026-12-07): a `@companion-of` comment line in the companion file.

const git = async (args: string[]) => {
  try {
    return { exit_code: 0, stdout: execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) };
  } catch (e) {
    return { exit_code: (e as { status?: number }).status ?? 1, stdout: "" };
  }
};
const read = (p: string) => readFileSync(`${REPO_ROOT}/${p}`, "utf8");
const trackedFiles = async () => (await git(["ls-files"])).stdout.split("\n").filter(Boolean);

describe("the annotation form", () => {
  it("reads a comment line as a glob or a kind annotation", () => {
    expect(parseAnnotationLine("a.ts", "// @companion-of src/x/*.ts: list it here")).toEqual({ file: "a.ts", token: "src/x/*.ts", note: "list it here" });
    expect(parseAnnotationLine("a.md", "<!-- @companion-of command: add a row -->")).toEqual({ file: "a.md", token: "command", note: "add a row" });
    expect(isGlobToken("command")).toBe(false);
  });

  it("skips prose that only mentions the form", () => {
    expect(parseAnnotationLine("a.md", "The line `@companion-of <glob or kind>: <what to add here>` is read")).toBeNull();
    expect(parseAnnotationLine("a.md", "// @companion-of <glob or kind>: <what>")).toBeNull();
    expect(parseAnnotationLine("a.md", "// @companion-of Bad_Kind: x")).toBeNull();
  });

  it("matches globs: * in a folder, ** across folders", () => {
    expect(globMatches("src/api/*.ts", "src/api/a.ts")).toBe(true);
    expect(globMatches("src/api/*.ts", "src/api/x/a.ts")).toBe(false);
    expect(globMatches("src/**/*.ts", "src/api/x/a.ts")).toBe(true);
    expect(globMatches("src/**/*.ts", "src/a.ts")).toBe(true);
    expect(globMatches("src/a?.ts", "src/ab.ts")).toBe(true);
    expect(globMatches("src/a.ts", "src/axts")).toBe(false);
  });
});

describe("matching", () => {
  const list: Annotation[] = [
    { file: "src/reg.ts", token: "src/feature/*.ts", note: "register it" },
    { file: "src/kinds.ts", token: "widget", note: "add the widget" },
  ];

  it("a glob annotation adds its file for each changed file the glob matches", () => {
    expect(annotationCompanions(list, ["src/feature/a.ts"], []).map((c) => c.path)).toEqual(["src/reg.ts"]);
    expect(annotationCompanions(list, ["src/other/a.ts"], [])).toEqual([]);
  });

  it("a kind annotation adds its file when the answer names the kind", () => {
    expect(annotationCompanions(list, ["src/other/a.ts"], ["widget"]).map((c) => c.path)).toEqual(["src/kinds.ts"]);
    expect(annotationKinds(list)).toEqual(["widget"]);
  });

  it("parseTriage drops a kind no annotation declares", () => {
    const out = parseTriage(answer({ change_kinds: ["widget", "nothing"] }), { kinds: ["widget"] });
    expect(out.ok && out.value.change_kinds).toEqual(["widget"]);
  });

  it("an added companion goes into allowed_paths with a note naming its reason", () => {
    const annotated = annotationCompanions(list, ["src/feature/a.ts"], []);
    const out = applyCompanions(answer({ allowed_paths: ["src/feature/"], files_to_change: ["src/feature/a.ts"], annotated_companions: annotated }), [], []);
    const spec = out.answer as { allowed_paths: string[]; applied_defaults: string[] };
    expect(spec.allowed_paths).toContain("src/reg.ts");
    expect(spec.applied_defaults.some((d) => d.includes("src/reg.ts: register it"))).toBe(true);
    expect(out.added).toContainEqual({ path: "src/reg.ts", because: "src/feature/a.ts" });
  });

  it("a gate file added through an annotation is in the spec and still touches the gate", () => {
    const gate = "src/controller/units/kernel.ts";
    const annotated = [{ path: gate, because: "store-read", reason: "x" }];
    const out = applyCompanions(answer({ allowed_paths: ["src/a.ts"], files_to_change: ["src/a.ts"], annotated_companions: annotated }), [], []);
    const allowed = (out.answer as { allowed_paths: string[] }).allowed_paths;
    expect(allowed).toContain(gate);
    expect(gatePathTouched(allowed)).not.toBeNull();
  });
});

describe("the annotations of this repository", () => {
  it("the first set each carry one annotation with its kind", async () => {
    const all = await readAnnotations(git);
    const kindOf = (file: string) => all.filter((a) => a.file === file).map((a) => a.token);
    expect(kindOf("src/controller/units/kernel.ts")).toEqual(["store-read"]);
    expect(kindOf("src/shared/settings-keys.ts")).toEqual(["settable-key"]);
    expect(kindOf("src/core/settings.ts")).toEqual(["settable-key"]);
    expect(kindOf("src/compose.ts")).toEqual(["component"]);
    expect(kindOf("SET_UP.md")).toEqual(["command"]);
    expect(kindOf("src/plugin-api.ts")).toEqual(["plugin-kind"]);
    expect(kindOf("tests/chat-commands-coverage.test.ts")).toEqual(["web/src/views/chat-commands.ts", "src/api/capabilities/*.ts"]);
  });

  it("the file-level pairs moved from factory.config.json are annotations (design 04-companions, 2026-12-17)", async () => {
    const all = await readAnnotations(git);
    const tokens = (file: string) => all.filter((a) => a.file === file).map((a) => a.token).sort();
    expect(tokens("tests/config-keys.test.ts")).toEqual(["src/config-keys.ts"]);
    expect(tokens("docs/design.md")).toEqual(["docs/design/**"]);
    expect(tokens("src/controller/table-docs.ts")).toEqual(["src/controller/migrations/**", "src/impl/store/sqlite/schema.ts"]);
    expect(tokens("src/impl/store/sqlite/schema.ts")).toContain("src/interfaces/factory-store.ts");
    expect(tokens("tests/store-contract.test.ts")).toContain("src/interfaces/factory-store.ts");
  });

  it("the companions design topic links its history file", () => {
    expect(read("docs/design/04-companions.md")).toContain("history/04-companions.md");
    expect(read("docs/design/history/04-companions.md")).toContain("decision changed 2026-12-17");
  });

  it("a spec that adds a settable key gets both settings files", async () => {
    const all = await readAnnotations(git);
    const annotated = annotationCompanions(all, ["src/controller/settings/new-key.setting.ts"], ["settable-key"]);
    const out = applyCompanions(answer({ allowed_paths: ["src/controller/settings/"], files_to_change: ["src/controller/settings/new-key.setting.ts"], annotated_companions: annotated }), [], []);
    expect((out.answer as { allowed_paths: string[] }).allowed_paths).toEqual(expect.arrayContaining(["src/core/settings.ts", "src/shared/settings-keys.ts"]));
  });

  it("ARCHITECTURE.md is read, and a plan that changes plugin-api, interfaces, a unit or compose gets it", async () => {
    const all = await readAnnotations(git);
    for (const file of ["src/plugin-api.ts", "src/interfaces/app-shell.ts", "src/controller/units/alarms/alarms.unit.ts", "src/compose.ts"]) {
      expect(annotationCompanions(all, [file], []).map((c) => c.path), file).toContain("ARCHITECTURE.md");
    }
  });

  it("every glob matches a tracked file", async () => {
    const files = await trackedFiles();
    const dead = (await readAnnotations(git)).filter((a) => isGlobToken(a.token) && !files.some((f) => globMatches(a.token, f)));
    expect(dead).toEqual([]);
  });

  it("a glob that matches nothing is reported", () => {
    expect(["src/a.ts"].some((f) => globMatches("src/none/*.ts", f))).toBe(false);
  });

  it("the golden review fixtures are not read", async () => {
    expect((await readAnnotations(git)).filter((a) => a.file.startsWith("src/worker/roles/review/golden/"))).toEqual([]);
  });
});

describe("docs and prompts", () => {
  it("AGENTS.md gives the form and the design file states it as the decision", () => {
    expect(read("AGENTS.md")).toContain("@companion-of <glob or kind>: <what to add here>");
    expect(read("docs/design/04-companions.md")).toContain("@companion-of <glob or kind>: <what to add here>");
  });

  it("the triage prompt lists every kind and the form; the implement prompt points at it", async () => {
    const triage = read("prompts/triage.md");
    for (const kind of annotationKinds(await readAnnotations(git))) expect(triage).toContain(kind);
    expect(triage).toContain("@companion-of");
    expect(read("prompts/implement.md")).toContain("@companion-of");
  });

  it("path_companions is deprecated with a removal plan, and the replaced text is in the history", () => {
    expect(read("docs/design/04-companions.md")).toMatch(/\*\*Deprecation\.\*\* `path_companions`[\s\S]*Removal plan/);
    expect(read("docs/design/history/04-triage.md")).toContain("`path_companions` in `factory.config.json` was the way to declare companions");
  });
});
