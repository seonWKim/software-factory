// The learned rules cut (design 07-self-improvement.md): one helper decides which rules the prompt text leaves out;
// the worker's section and the rules API (applied.left_out, applied.cap) both use it.
import { describe, expect, it } from "vitest";
import { LEARNED_RULES_MAX, LearnedRules, cutLearnedRules } from "../src/core/learned-rules.js";
import type { TacitRule } from "../src/interfaces/tacit-ledger.js";
import { silent } from "./helpers/fakes/config.js";

const rule = (id: string, def: string): TacitRule => ({ id, name: id, default: def, exceptions: "", scope: "" });

describe("cutLearnedRules", () => {
  it("under the cap marks nothing and keeps the whole text", () => {
    const r = cutLearnedRules([rule("C-1", "a"), rule("C-2", "b")]);
    expect(r).toEqual({ text: "- a\n- b", leftOut: [], dropped: 0 });
  });

  it("marks a rule cut in the middle and every rule after it; a rule with no default is never marked", () => {
    const rules = [rule("C-1", "x".repeat(3000)), rule("C-2", "y".repeat(2000)), rule("C-3", ""), rule("C-4", "z")];
    const r = cutLearnedRules(rules);
    expect(r.leftOut).toEqual(["C-2", "C-4"]);
    expect(r.text).toHaveLength(LEARNED_RULES_MAX);
    expect(r.dropped).toBeGreaterThan(0);
  });

  it("the worker's section is that text, unchanged", async () => {
    const rules = [rule("C-1", "x".repeat(3000)), rule("C-2", "y".repeat(2000))];
    const out = await new LearnedRules({ enabled: true, rules: async () => rules }).read(silent);
    expect(out.endsWith(cutLearnedRules(rules).text)).toBe(true);
  });
});
