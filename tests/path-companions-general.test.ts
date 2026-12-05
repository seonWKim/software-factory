import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMPANION_RULES, applyCompanions, refusedCompanion } from "../src/core/companions.js";
import { GATE_PATHS } from "../src/core/improver.js";
import { parseTriage } from "../src/shared/outputs.js";
import type { Floor } from "../src/shared/policy.js";
import { renderSpec } from "../src/shared/spec-comment.js";
import { PROTECTED_PATHS } from "../src/core/standing.js";
import { REPO_ROOT, allowedAfter, answer } from "./helpers/classifier.js";

// Path companions (design 04-triage.md, issue #224): a change to one path also needs others. The controller
// adds them to a triage answer's allowed_paths before the answer is checked.

describe("built-in companion rules", () => {
  it("every fixed path a rule names exists in the repository", () => {
    const fixed = COMPANION_RULES.flatMap((r) => r.fixed ?? []);
    expect(fixed).toEqual(expect.arrayContaining(["schema/sqlite/controller.sql", "src/api/index.ts", "web/src/api/generated.ts", "docs/api/openapi.json", "web/src/i18n/en/settings.ts", "web/src/views/settings/advanced-groups.ts"]));
    expect(fixed.filter((p) => !existsSync(join(REPO_ROOT, p)))).toEqual([]);
  });

  it("a path already covered is not added again", () => {
    const out = applyCompanions(
      answer({ allowed_paths: ["docs/design/", "tests/"], files_to_change: ["docs/design/04-triage.md", "src/core/hotspots.ts"] }),
      [],
      [],
    );
    expect(out.added).toEqual([]);
  });

  it("refuses every gate path, protected path and floor path a rule could give", () => {
    const protectedPaths = Object.values(PROTECTED_PATHS).flat();
    for (const p of [...GATE_PATHS, ...protectedPaths, "tests/architecture/lib.test.ts", "src/worker/roles/review/golden/1/instruction.md"]) {
      expect(refusedCompanion(p, [])).toBe(true);
    }
    expect(refusedCompanion("tests/hotspots.test.ts", [])).toBe(false);
    expect(refusedCompanion("tests/hotspots.test.ts", [{ prefix: "tests/", tier: 3 }])).toBe(true);
  });

  it("no rule adds a path when its `also` path is under a floor", () => {
    const floors: Floor[] = [
      { prefix: "docs/design/history/", tier: 3 },
      { prefix: "tests/hotspots.test.ts", tier: 4 },
      { prefix: "web/src/i18n/", tier: 3 },
    ];
    const { paths, added } = allowedAfter(["docs/design/04-triage.md", "src/core/hotspots.ts", "web/src/views/tasks.tsx", "src/shared/policy.ts"], floors);
    for (const p of ["docs/design/history/04-triage.md", "tests/hotspots.test.ts", "web/src/i18n/en/tasks.ts", "web/src/i18n/en.ts"]) {
      expect(paths).not.toContain(p);
    }
    expect(added.filter((a) => refusedCompanion(a.path, floors))).toEqual([]);
    // A rule's path not under a floor is still added.
    expect(paths).toContain("tests/policy.test.ts");
  });

  it("a config entry is not refused: the refusal is the built-in rules' only", () => {
    const out = applyCompanions(answer({ allowed_paths: ["docs/a.md"], files_to_change: ["docs/a.md"] }), [{ when: "docs/a.md", also: ["prompts/x.md"] }], []);
    expect(out.added).toEqual([{ path: "prompts/x.md", because: "docs/a.md" }]);
  });

  it("each added path is listed in the spec under the path_companions heading with the file that caused it", () => {
    const raw = answer({ allowed_paths: ["docs/design/04-triage.md"], files_to_change: ["docs/design/04-triage.md"] });
    const out = applyCompanions(raw, [], []);
    const spec = parseTriage(out.answer);
    if (!spec.ok) throw new Error("parse");
    const text = renderSpec(spec.value, 2, { added: out.added });
    expect(text).toContain("Added by `path_companions`:");
    expect(text).toContain("- `docs/design/history/04-triage.md`: added because the spec names `docs/design/04-triage.md`");
  });

  it("an answer that matches no rule keeps the same allowed_paths and the same spec text", () => {
    const raw = answer({ allowed_paths: ["README.md"], files_to_change: ["README.md"] });
    const out = applyCompanions(raw, [], []);
    expect(out.answer).toBe(raw);
    expect(out.added).toEqual([]);
    const before = parseTriage(raw), after = parseTriage(out.answer);
    if (!before.ok || !after.ok) throw new Error("parse");
    expect(renderSpec(after.value, 2, { added: out.added })).toBe(renderSpec(before.value, 2));
  });
});
