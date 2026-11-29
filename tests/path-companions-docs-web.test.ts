import { describe, expect, it } from "vitest";
import { applyCompanions } from "../src/core/companions.js";
import { allowedAfter, answer } from "./helpers/classifier.js";

// Path companions (design 04-triage.md, issue #224): a change to one path also needs others. The controller
// adds them to a triage answer's allowed_paths before the answer is checked.

describe("built-in companion rules", () => {
  it("a design topic file adds its History file, naming the topic", () => {
    const { paths, added } = allowedAfter(["docs/design/04-triage.md"]);
    expect(paths).toContain("docs/design/history/04-triage.md");
    expect(added).toContainEqual({ path: "docs/design/history/04-triage.md", because: "docs/design/04-triage.md" });
    expect(allowedAfter(["docs/design/history/04-triage.md"]).added).toEqual([]);
    expect(allowedAfter(["docs/plugins/forge.md"]).added).toEqual([]);
  });

  it.each([
    ["web/src/views/tasks.tsx", "web/src/i18n/en/tasks.ts"],
    ["web/src/views/settings-calendar.tsx", "web/src/i18n/en/settings.ts"],
    ["web/src/views/settings/editor.tsx", "web/src/i18n/en/settings.ts"],
    ["web/src/components/rules.tsx", "web/src/i18n/en/rules.ts"],
  ])("a web view or component %s whose area file exists adds only its i18n area file %s, not the barrel", (file, area) => {
    const { paths, added } = allowedAfter([file]);
    expect(paths).toContain(area);
    expect(added).toContainEqual({ path: area, because: file });
    expect(paths).not.toContain("web/src/i18n/en.ts");
    expect(added.map((a) => a.path)).not.toContain("web/src/i18n/en.ts");
  });

  it("a new area file named by triage also adds the generated barrel the answer names", () => {
    const view = "web/src/views/quotas.tsx";
    const out = applyCompanions(
      answer({ allowed_paths: [view, "web/src/i18n/en/quotas.ts"], files_to_change: [view, "web/src/i18n/en/quotas.ts", "web/src/i18n/en.ts"] }),
      [],
      [],
    );
    const paths = (out.answer as { allowed_paths: string[] }).allowed_paths;
    expect(paths).toContain("web/src/i18n/en/quotas.ts");
    expect(paths).toContain("web/src/i18n/en.ts");
    expect(out.added).toContainEqual({ path: "web/src/i18n/en.ts", because: "web/src/i18n/en.ts" });
  });

  it("a plan for one page's text names neither the design index nor the barrel", () => {
    const { paths } = allowedAfter(["web/src/views/tasks.tsx", "web/src/i18n/en/tasks.ts"]);
    expect(paths).not.toContain("docs/design.md");
    expect(paths).not.toContain("web/src/i18n/en.ts");
  });

  it("a web file that names no area adds neither an area file nor the barrel", () => {
    for (const file of ["web/src/App.tsx", "web/src/components/ui/button.tsx", "web/src/api.ts"]) {
      expect(allowedAfter([file]).added.filter((a) => a.path.startsWith("web/src/i18n/"))).toEqual([]);
    }
  });

  it.each([
    ["src/core/hotspots.ts", "tests/hotspots.test.ts"],
    ["src/migrate-drain.ts", "tests/migrate-drain.test.ts"],
    ["src/cli/handlers/plugins/plugins.command.ts", "tests/plugins.test.ts"],
    ["src/ui/page.tsx", "tests/page.test.tsx"],
  ])("a source file %s adds its covering test %s by name", (file, test) => {
    const { paths, added } = allowedAfter([file]);
    expect(paths).toContain(test);
    expect(added).toContainEqual({ path: test, because: file });
  });

  it("a test, a doc or a non-source file adds no test", () => {
    for (const file of ["tests/hotspots.test.ts", "docs/setup.md", "schema/sqlite/bus.sql", "src/types.d.ts", "src/index.ts", "web/src/views/data.tsx", "scripts/x.ts"]) {
      expect(allowedAfter([file]).added.filter((a) => a.path.startsWith("tests/"))).toEqual([]);
    }
  });
});
