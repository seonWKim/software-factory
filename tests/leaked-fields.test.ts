import { describe, expect, it } from "vitest";
import { recoverLeakedFields } from "../src/shared/leaked-fields.js";

// Fields leaked into the string before them (design 04-triage, 2026-12-05): wi_df19d3a2, wi_b9bc58ff and wi_2b016c7d
// came back with `problem` ending `</problem>\n<parameter name="decisions">[…]` and no `decisions` key.
const KEYS = ["problem", "decisions", "tier", "in_short"];
const DECISIONS = [{ question: "Which colour?", reason: "Not named.", options: ["blue", "red"], default: "blue", owner_only: false }];

describe("recoverLeakedFields", () => {
  it("moves a leaked JSON parameter back to its key and cuts the field at its closing tag", () => {
    const answer = { in_short: "x", problem: `The tab group is blue.</problem>\n<parameter name="decisions">${JSON.stringify(DECISIONS)}` };
    expect(recoverLeakedFields(answer, KEYS)).toEqual({ in_short: "x", problem: "The tab group is blue.", decisions: DECISIONS });
  });

  it("recovers several leaked parameters, closed or not, as JSON or text", () => {
    const answer = { problem: `P.</problem>\n<parameter name="tier">2</parameter>\n<parameter name="in_short">Short text</parameter>` };
    expect(recoverLeakedFields(answer, KEYS)).toEqual({ problem: "P.", tier: 2, in_short: "Short text" });
  });

  it("leaves the answer as it is when a leaked name is not a schema key, is already given, or the closing tag is another field's", () => {
    for (const answer of [
      { problem: `P.</problem>\n<parameter name="other">1` },
      { problem: `P.</problem>\n<parameter name="tier">1`, tier: 3 },
      { problem: `P.</in_short>\n<parameter name="tier">1` },
      { problem: "Quotes `</problem>` with no parameter." },
    ]) expect(recoverLeakedFields(answer, KEYS)).toBe(answer);
  });
});
