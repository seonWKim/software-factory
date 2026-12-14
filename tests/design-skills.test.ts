import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// design-system/skills/ holds other people's design guides, which agents read as guidance. Each copy was read in full
// before it was added, so an edit that skips SOURCES.md, or an unread file added beside them, must fail here.
const SKILLS = join(import.meta.dirname, "..", "design-system", "skills");
const OURS = ["README.md", "SOURCES.md"];
/** Text that has an agent fetch or run something, or use Impeccable's program, which we left out. */
const RUNS = /\bnpx\s|\bnpm (?:i|install|exec)\b|\bcurl\s|\bwget\s|\{\{scripts_path\}\}|\bimpeccable (?:shot|detect|measure|critique-storage|context)\b/;

const copies = readdirSync(SKILLS, { recursive: true, withFileTypes: true })
  .filter((e) => !e.isDirectory())
  .map((e) => relative(SKILLS, join(e.parentPath, e.name)).split("\\").join("/"))
  .filter((f) => !OURS.includes(f))
  .sort();

describe("design-system/skills", () => {
  it("every copied file is listed in SOURCES.md with its SHA-256, and no listed file is missing", () => {
    const rows = [...readFileSync(join(SKILLS, "SOURCES.md"), "utf8").matchAll(/^\| `([^`]+)` \| `[^`]+` \| `([0-9a-f]{64})` \|/gm)];
    const recorded = Object.fromEntries(rows.map((m) => [m[1]!, m[2]!]));
    const actual = Object.fromEntries(copies.map((f) => [f, createHash("sha256").update(readFileSync(join(SKILLS, f))).digest("hex")]));
    expect(actual).toEqual(recorded);
  });

  it("holds only text, with no step that downloads or runs a program", () => {
    expect(copies.filter((f) => !/(?:\.md|\/LICENSE)$/.test(f))).toEqual([]);
    expect(copies.filter((f) => RUNS.test(readFileSync(join(SKILLS, f), "utf8")))).toEqual([]);
  });
});
