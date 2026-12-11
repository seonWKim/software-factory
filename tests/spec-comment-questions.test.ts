import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parseTriage, TRIAGE_SCHEMA } from "../src/shared/outputs.js";
import { renderSpec } from "../src/shared/spec-comment.js";
import { lines, spec } from "./spec-comment-fixtures.js";

describe("triage decisions as questions (issue #526)", () => {
  const { scope: _s, ...noScope } = spec;
  const current = { ...noScope, in_scope: ["The CI check."], out_of_scope: ["The review agent."] };
  const ask = {
    question: "Fail the job, or only warn?", reason: "A failing job blocks merges.", options: ["Fail the job", "Only warn"], default: "Only warn",
    owner_only: false,
  };
  const free = { question: "Name the step?", reason: "It shows in CI.", options: [], default: "scope", owner_only: false };

  it("the schema asks each decision for its question, reason, options and default", () => {
    const item = TRIAGE_SCHEMA.properties.decisions.items;
    expect(item.required).toEqual(expect.arrayContaining(["question", "reason", "options", "default", "owner_only"]));
    expect(item.properties.options).toMatchObject({ type: "array", items: { type: "string" } });
  });

  it("keeps the reason and options on the parsed decision, the question as its text", () => {
    const r = parseTriage({ ...current, decisions: [ask, free] });
    expect(r.ok && r.value.decision_items).toEqual([
      { text: ask.question, default: "Only warn", owner_only: false, reason: ask.reason, options: ask.options },
      { text: free.question, default: "scope", owner_only: false, reason: free.reason },
    ]);
    // A stored, parsed answer parses the same.
    const again = r.ok ? parseTriage(r.value) : r;
    expect(again.ok && again.value.decision_items).toEqual(r.ok && r.value.decision_items);
  });

  it("a layout decision keeps its marker; a decision without one still parses with none (the layout marker)", () => {
    const layout = { ...ask, layout: true, options: ["[Header]\n[Cards]", "[Header]\n[List]"], default: "[Header]\n[List]" };
    expect(TRIAGE_SCHEMA.properties.decisions.items.properties.layout).toMatchObject({ type: "boolean" });
    const r = parseTriage({ ...current, decisions: [ask, layout, { ...free, layout: false }] });
    expect(r.ok && r.value.decision_items?.map((d) => d.layout)).toEqual([undefined, true, undefined]);
    const again = r.ok ? parseTriage(r.value) : r;
    expect(again.ok && again.value.decision_items).toEqual(r.ok && r.value.decision_items);
    const error = (d: object) => {
      const x = parseTriage({ ...current, decisions: [d] });
      return x.ok ? null : x.error;
    };
    expect(error({ ...layout, layout: "yes" })).toBe("decisions[0].layout: must be true or false");
    expect(error({ ...layout, options: [] , default: "x" })).toContain("decisions[0].options:");
    expect(error({ ...layout, options: ["a", "b", "c", "d"], default: "a" })).toContain("a layout decision needs 2 to 3 options");
    expect(error({ ...layout, options: ["a", "b", "c"], default: "a" })).toBeNull();
  });

  it("refuses any other shape and names the field", () => {
    const error = (d: object) => {
      const r = parseTriage({ ...current, decisions: [free, d] });
      return r.ok ? null : r.error;
    };
    expect(error({ ...ask, question: "" })).toBe("decisions[1].question: must be a non-empty string");
    expect(error({ ...ask, reason: undefined })).toBe("decisions[1].reason: must be a non-empty string");
    expect(error({ ...ask, options: ["only one"] })).toContain("decisions[1].options:");
    expect(error({ ...ask, options: ["a", "b", "c", "d", "e"] })).toContain("decisions[1].options:");
    expect(error({ ...ask, options: ["a", ""] })).toContain("decisions[1].options:");
    expect(error({ ...ask, default: "Something else" })).toBe("decisions[1].default: must be one of the options");
    expect(error({ ...ask, default: 3 })).toBe("decisions[1].default: must be a string");
    expect(error({ ...ask, owner_only: "no" })).toBe("decisions[1].owner_only: must be true or false");
    expect(error({ nothing: true })).toBe("decisions[1].question: must be a non-empty string");
    expect(error({ ...ask, reason: "<invoke name=\"x\">" })).toBe("decisions: tool-call markup outside code");
  });

  it("the comment keeps the wording, numbered 1, 2, ...; options and reasons stay off it", () => {
    const r = parseTriage({ ...current, decisions: [ask, { ...free, owner_only: true }] });
    if (!r.ok) throw new Error(r.error);
    const body = renderSpec(r.value, 2);
    expect(body).toContain(
      "### Decisions for you\n1. Fail the job, or only warn? Proposed default: Only warn.\n2. Name the step? Proposed default: scope. (owner only)\n",
    );
    expect(body).not.toContain(ask.reason);
    expect(body).not.toContain("Fail the job\", ");
    expect(body).not.toContain(free.reason);
  });

  it("the triage prompt asks for each decision's question, reason, options and default; implement and review name the section", () => {
    const read = (name: string) => readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), "utf8");
    const triage = read("triage");
    for (const field of ['"question"', '"reason"', '"options"', '"default"', "2 to 4", "`N: <answer>`"]) expect(triage).toContain(field);
    for (const name of ["implement", "review"]) expect(read(name)).toContain('"Decisions for the spec"');
  });

  describe("option changes (design 04-triage, 2026-11-21)", () => {
    const change = { option: "Fail the job", extra_paths: ["docs/ci.md"], done_when: ["CI fails the job when files outside allowed_paths change"] };
    const withChanges = { ...ask, option_changes: [change, { option: "Only warn", extra_paths: [], done_when: [] }] };

    it("the schema asks each decision for its option changes: the option, its extra paths and its done-when lines", () => {
      const item = TRIAGE_SCHEMA.properties.decisions.items;
      expect(item.required).toContain("option_changes");
      expect((item.properties.option_changes as { items: { required: string[] } }).items.required).toEqual(expect.arrayContaining(["option", "extra_paths", "done_when"]));
    });

    it("the parser keeps each option's extra paths and done-when lines, drops an entry that changes nothing, and a stored answer parses the same", () => {
      const r = parseTriage({ ...current, decisions: [withChanges, free] });
      if (!r.ok) throw new Error(r.error);
      expect(r.value.decision_items?.[0]).toEqual({ text: ask.question, default: "Only warn", owner_only: false, reason: ask.reason, options: ask.options, option_changes: [change] });
      expect(r.value.decision_items?.[1]).not.toHaveProperty("option_changes");
      const again = parseTriage(r.value);
      expect(again.ok && again.value.decision_items).toEqual(r.value.decision_items);
    });

    it("an older decision with plain-string options and no option changes parses unchanged", () => {
      const r = parseTriage({ ...current, decision_items: [{ text: ask.question, default: "Only warn", owner_only: false, reason: ask.reason, options: ask.options }] });
      expect(r.ok && r.value.decision_items).toEqual([{ text: ask.question, default: "Only warn", owner_only: false, reason: ask.reason, options: ask.options }]);
    });

    it("refuses a change naming no option, an option twice, an unsafe or owner-only path, and markup in a done-when line", () => {
      const error = (option_changes: unknown) => {
        const r = parseTriage({ ...current, decisions: [free, { ...ask, option_changes }] });
        return r.ok ? null : r.error;
      };
      expect(error("x")).toBe("decisions[1].option_changes: must be a list");
      expect(error([{ ...change, option: "Something else" }])).toBe("decisions[1].option_changes[0].option: must be one of the options");
      expect(error([change, change])).toBe("decisions[1].option_changes[1].option: names an option twice");
      expect(error([{ ...change, extra_paths: ["../etc"] }])).toBe("decisions[1].option_changes[0].extra_paths: must be repo-relative paths");
      expect(error([{ ...change, extra_paths: [".claude/settings.json"] }])).toContain(".claude/ paths are owner-only");
      expect(error([{ ...change, done_when: [3] }])).toBe("decisions[1].option_changes[0].done_when: must be a list of strings");
      expect(error([{ ...change, done_when: ["<invoke name=\"x\">"] }])).toBe("decisions: tool-call markup outside code");
    });

    it("the spec comment shows each option's extra paths and done-when changes under its decision, before the answer block", () => {
      const r = parseTriage({ ...current, decisions: [withChanges, free] });
      if (!r.ok) throw new Error(r.error);
      const body = renderSpec(r.value, 2);
      expect(body).toContain(
        "1. Fail the job, or only warn? Proposed default: Only warn.\n" +
          "   - If you answer \"Fail the job\": needs `docs/ci.md` (add with `+paths`); changes done when: CI fails the job when files outside allowed_paths change\n" +
          "2. Name the step? Proposed default: scope.\n",
      );
      expect(body.indexOf("If you answer")).toBeLessThan(body.indexOf("To answer, reply `/approve`"));
      expect(body).not.toContain("If you answer \"Only warn\"");
    });
  });

  describe("an option that closes the item (design 04-triage, 2026-11-30)", () => {
    const closing = { ...ask, options: ["yes", "no"], default: "no", option_changes: [{ option: "no", extra_paths: [], done_when: [], closes_item: true }, { option: "yes", extra_paths: [], done_when: [], closes_item: false }] };

    it("the schema asks each option change for closes_item", () => {
      const changes = TRIAGE_SCHEMA.properties.decisions.items.properties.option_changes as { items: { required: string[]; properties: Record<string, { type: string }> } };
      expect(changes.items.required).toContain("closes_item");
      expect(changes.items.properties.closes_item!.type).toBe("boolean");
    });

    it("the parser keeps an entry whose only change is closes_item: true, drops one with closes_item false, and refuses a non-boolean", () => {
      const r = parseTriage({ ...current, decisions: [closing] });
      if (!r.ok) throw new Error(r.error);
      expect(r.value.decision_items?.[0]?.option_changes).toEqual([{ option: "no", extra_paths: [], done_when: [], closes_item: true }]);
      const again = parseTriage(r.value);
      expect(again.ok && again.value.decision_items).toEqual(r.value.decision_items);
      const bad = parseTriage({ ...current, decisions: [{ ...closing, option_changes: [{ option: "no", extra_paths: [], done_when: [], closes_item: "yes" }] }] });
      expect(bad.ok ? null : bad.error).toBe("decisions[0].option_changes[0].closes_item: must be true or false");
    });

    it("the spec comment says under the marked option that the approval closes the item", () => {
      const r = parseTriage({ ...current, decisions: [closing] });
      if (!r.ok) throw new Error(r.error);
      const body = renderSpec(r.value, 2);
      expect(body).toContain("   - If you answer \"no\": the approval closes the item at approval, with no implement run (`wont_do`)\n");
      expect(body).not.toContain("If you answer \"yes\"");
    });

    it("the triage prompt says when to set closes_item", () => {
      const triage = readFileSync(new URL("../prompts/triage.md", import.meta.url), "utf8");
      expect(triage).toContain('"closes_item"');
    });
  });

  it("the triage prompt asks for option changes, and an explicit instruction in revise feedback sets the default of the decision it answers", () => {
    const triage = readFileSync(new URL("../prompts/triage.md", import.meta.url), "utf8");
    for (const field of ['"option_changes"', '"extra_paths"', '"done_when"']) expect(triage).toContain(field);
    expect(triage).toContain("An explicit instruction in the revision feedback");
    expect(triage).toContain("sets the\ndefault of the decision it answers: that decision's default is the instruction, never its opposite.");
  });

  it("a stored plain-text decision from an older triage still parses and renders", () => {
    const r = parseTriage({ ...current, decision_items: ["Ship behind a flag?"] });
    if (!r.ok) throw new Error(r.error);
    expect(r.value.decision_items).toEqual([{ text: "Ship behind a flag?", default: null, owner_only: true }]);
    expect(renderSpec(r.value, 2)).toContain("### Decisions for you\n1. Ship behind a flag?\n");
  });
});
