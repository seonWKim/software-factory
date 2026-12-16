// Phase 3 of the imported-skill apply (design 11-plugin-import): the stored text of a skill the owner applied to a
// run kind reaches that run's prompt under `## Imported skills`. Store and fakes only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { joinGuidance } from "../src/core/learned-rules.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { IMPORTED_SKILLS_MAX, ImportedSkills } from "../src/impl/capability/imported-skills-guidance.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { newStore } from "./helpers/store.js";

const AT = "2026-12-14T09:00:00.000Z";

function logger() {
  const warnings: string[] = [];
  return { warnings, info: () => {}, warn: (m: string) => void warnings.push(m), error: () => {} };
}

async function setup() {
  const { store } = await newStore(new FakeClock(AT));
  const db = storeSql(store);
  let n = 0;
  /** One imported skill: its ref row and each stored version's text (version 1, 2, ...). */
  const skill = async (name: string, o: { kinds?: string[] | null; files?: string[] | null; versions?: string[]; kind?: string }) => {
    const id = `ref_${++n}`;
    await db.run(
      "INSERT INTO ext_skill_refs (id, source, kind, name, path, sha256, added_by, created_at, updated_at, run_kinds, file_patterns) VALUES (?, 'claude', ?, ?, ?, 'h', 'u', ?, ?, ?, ?)",
      [id, o.kind ?? "skill", name, `/home/${name}/SKILL.md`, AT, AT, o.kinds === null || o.kinds === undefined ? null : JSON.stringify(o.kinds), o.files === null || o.files === undefined ? null : JSON.stringify(o.files)],
    );
    for (const [i, text] of (o.versions ?? [`${name} text`]).entries()) {
      await db.run("INSERT INTO ext_skill_versions (ref_id, version, folder_hash, text, source, created_at) VALUES (?, ?, 'f', ?, 'claude', ?)", [id, i + 1, text, AT]);
    }
  };
  return { source: new ImportedSkills(storeSql(store)), skill };
}

describe("imported skills in a run's prompt", () => {
  it("adds the latest stored text of a skill whose kind and file patterns match", async () => {
    const s = await setup();
    await s.skill("review-helper", { kinds: ["implement", "review"], files: ["src/**"], versions: ["old text", "newest text"] });
    const text = await s.source.read(logger(), { kind: "implement", allowed_paths: ["src/a/b.ts"] });
    expect(text.startsWith("## Imported skills")).toBe(true);
    expect(text).toContain("review-helper");
    expect(text).toContain("claude");
    expect(text).toContain("newest text");
    expect(text).not.toContain("old text");
  });

  it("gives a skill with no patterns to every run of its kinds, and a skill with patterns to no triage run", async () => {
    const s = await setup();
    await s.skill("plain", { kinds: ["triage", "review"], files: null, versions: ["plain text"] });
    await s.skill("empty-list", { kinds: ["triage"], files: [], versions: ["empty-list text"] });
    await s.skill("scoped", { kinds: ["triage", "review"], files: ["src/**"], versions: ["scoped text"] });
    const triage = await s.source.read(logger(), { kind: "triage", allowed_paths: [] });
    expect(triage).toContain("plain text");
    expect(triage).toContain("empty-list text");
    expect(triage).not.toContain("scoped text");
    const triageNoPaths = await s.source.read(logger(), { kind: "triage" });
    expect(triageNoPaths).toContain("plain text");
    expect(await s.source.read(logger(), { kind: "review", allowed_paths: ["src/x.ts"] })).toContain("scoped text");
  });

  it("gives nothing to another kind, a run with no matching path, no scope, or a row that is not applied", async () => {
    const s = await setup();
    await s.skill("scoped", { kinds: ["implement"], files: ["src/**"] });
    await s.skill("unapplied", { kinds: null });
    await s.skill("a-command", { kinds: ["implement"], kind: "command" });
    expect(await s.source.read(logger(), { kind: "review", allowed_paths: ["src/x.ts"] })).toBe("");
    expect(await s.source.read(logger(), { kind: "implement", allowed_paths: ["docs/x.md"] })).toBe("");
    expect(await s.source.read(logger())).toBe("");
    expect(await s.source.read(logger(), { allowed_paths: ["src/x.ts"] })).toBe("");
    expect(await s.source.read(logger(), { kind: "implement", allowed_paths: ["src/x.ts"] })).toContain("scoped text");
    expect(await s.source.read(logger(), { kind: "implement", allowed_paths: ["src/x.ts"] })).not.toMatch(/unapplied|a-command/);
  });

  it("reads the stored text, not a file, and adds only text", async () => {
    const s = await setup();
    await s.skill("stored", { kinds: ["review"], versions: ["from the store"] }); // /home/stored/SKILL.md does not exist
    const out = await joinGuidance([s.source]).read(logger(), { kind: "review", allowed_paths: [] });
    expect(out).toContain("from the store");
    const src = readFileSync(join(import.meta.dirname, "..", "src", "impl", "capability", "imported-skills-guidance.ts"), "utf8");
    expect(src).not.toMatch(/from "node:(fs|net|http|https|child_process)|process\.env|fetch\(/);
  });

  it("caps the section and logs a warning for the cut text", async () => {
    const s = await setup();
    await s.skill("big", { kinds: ["review"], versions: ["x".repeat(IMPORTED_SKILLS_MAX + 500)] });
    const log = logger();
    const out = await s.source.read(log, { kind: "review", allowed_paths: [] });
    expect(out.length).toBeLessThan(IMPORTED_SKILLS_MAX + 1000);
    expect(out).not.toContain("x".repeat(IMPORTED_SKILLS_MAX + 1));
    expect(log.warnings).toEqual(["imported skills over their cap; the rest was cut"]);
    const small = logger();
    await setup().then(async (t) => { await t.skill("ok", { kinds: ["review"] }); await t.source.read(small, { kind: "review" }); });
    expect(small.warnings).toEqual([]);
  });

  it("joinGuidance passes the scope to each source", async () => {
    const seen: unknown[] = [];
    const spy = { read: async (_l: unknown, scope?: unknown) => (seen.push(scope), "") };
    await joinGuidance([spy as never, spy as never]).read(logger(), { kind: "resolve", allowed_paths: ["a"] });
    expect(seen).toEqual([{ kind: "resolve", allowed_paths: ["a"] }, { kind: "resolve", allowed_paths: ["a"] }]);
  });
});
