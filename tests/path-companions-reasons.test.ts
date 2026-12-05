import { describe, expect, it } from "vitest";
import { applyCompanions, companionNote } from "../src/core/companions.js"; import { type PathCompanion } from "../src/shared/config-types.js";
import { MAX_APPLIED_DEFAULTS, parseTriage } from "../src/shared/outputs.js";
import { answer } from "./helpers/classifier.js";

// Path companions (design 04-triage.md, issue #224): a change to one path also needs others. The controller
// adds them to a triage answer's allowed_paths before the answer is checked.

// Built-in rules (decided 2026-11-18): a file's companions read from its path alone, since triage has no clone.
// Decided 2026-11-22 (wi_3f9ab60a): an entry may say why (`reason`, noted in the spec's applied defaults) and may
// need more named paths (`with`), so a rule fires only on the change it is for.
describe("companion rule reasons and `with`", () => {
  const STORE: PathCompanion = { when: "src/store.ts", also: ["src/store/"], reason: "the store is at its line budget" };
  const out = (files: string[], companions: PathCompanion[], over: Record<string, unknown> = {}) => {
    const r = applyCompanions(answer({ allowed_paths: files, files_to_change: files, ...over }), companions, []);
    return { ...(r.answer as { allowed_paths: string[]; applied_defaults?: string[] }), added: r.added };
  };

  it("a matching rule adds its paths and notes its reason under the applied defaults, after triage's own", () => {
    const a = out(["src/store.ts"], [STORE], { applied_defaults: ["Owner default: keep the CLI flag."] });
    expect(a.allowed_paths).toContain("src/store/");
    expect(a.applied_defaults).toEqual(["Owner default: keep the CLI flag.", "Added by companion rule: the store is at its line budget"]);
    expect(parseTriage(a).ok).toBe(true);
  });

  it("a rule that does not match adds no path and no note", () => {
    const a = out(["src/other.ts"], [STORE]);
    expect(a.allowed_paths).not.toContain("src/store/");
    expect(a.applied_defaults).toBeUndefined();
  });

  it("a rule whose paths are already allowed adds no note", () => {
    expect(out(["src/store.ts", "src/store/"], [STORE]).applied_defaults).toBeUndefined();
  });

  it("a rule with no reason adds its paths and no note", () => {
    const a = out(["src/store.ts"], [{ when: "src/store.ts", also: ["src/store/"] }]);
    expect(a.allowed_paths).toContain("src/store/");
    expect(a.applied_defaults).toBeUndefined();
  });

  it("two rules with the same reason give one note", () => {
    const twin: PathCompanion = { when: "src/store.ts", also: ["docs/store.md"], reason: STORE.reason! };
    expect(out(["src/store.ts"], [STORE, twin]).applied_defaults?.filter((d) => d.startsWith("Added by companion rule"))).toHaveLength(1);
  });

  it("notes that would pass the applied-defaults limit share one line; with no room left none is added", () => {
    const rules: PathCompanion[] = [STORE, { when: "src/store.ts", also: ["docs/x.md"], reason: "x" }];
    const nine = Array.from({ length: MAX_APPLIED_DEFAULTS - 1 }, (_, i) => `d${i}`);
    expect(out(["src/store.ts"], rules, { applied_defaults: nine }).applied_defaults).toEqual([...nine, companionNote("the store is at its line budget; x")]);
    const full = Array.from({ length: MAX_APPLIED_DEFAULTS }, (_, i) => `d${i}`);
    const a = out(["src/store.ts"], rules, { applied_defaults: full });
    expect(a.applied_defaults).toEqual(full);
    expect(a.allowed_paths).toContain("src/store/");
    expect(parseTriage(a).ok).toBe(true);
  });

  it("a rule with `with` applies only when files_to_change names every `with` path too", () => {
    const kind: PathCompanion = { when: "lib/types.ts", with: ["lib/runs/"], also: ["lib/kinds.ts"], reason: "a new run kind" };
    expect(out(["lib/types.ts"], [kind]).added).toEqual([]);
    expect(out(["lib/runs/a/a.run.ts"], [kind]).added).toEqual([]);
    const both = out(["lib/types.ts", "lib/runs/a/a.run.ts"], [kind]);
    expect(both.added).toEqual([{ path: "lib/kinds.ts", because: "lib/types.ts" }]);
    expect(both.applied_defaults).toContain("Added by companion rule: a new run kind");
  });
});
