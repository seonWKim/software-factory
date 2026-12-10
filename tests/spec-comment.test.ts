import { describe, expect, it } from "vitest";
import { renderSpec, repeatsDone } from "../src/shared/spec-comment.js";
import { FOOTER, HEADINGS, IN_SHORT, lines, listed, spec } from "./spec-comment-fixtures.js";

describe("renderSpec", () => {
  it("opens with the heading, then the In short section, then the in_short text, nothing before them", () => {
    const body = renderSpec(spec, 2);
    const l = lines(body);
    expect(l[0]).toBe("## Factory spec");
    const rest = l.slice(1).filter((x) => x.trim() !== "");
    expect(rest[0]).toBe("### In short (AS-IS → TO-BE)");
    expect(body).toContain(`## Factory spec\n\n### In short (AS-IS → TO-BE)\n${IN_SHORT.replace("\nTO-BE:", "\n\nTO-BE:")}\n`);
  });

  it("renders a one-paragraph in_short as two paragraphs, AS-IS then TO-BE", () => {
    const body = renderSpec({ ...spec, in_short: "AS-IS: Eight files differ. TO-BE: One helper." }, 2);
    expect(body).toContain("### In short (AS-IS → TO-BE)\nAS-IS: Eight files differ.\n\nTO-BE: One helper.\n");
  });

  it("puts Problem second and Decisions for you third, the sections in order and the footer last", () => {
    const body = renderSpec(listed, 3, { floor: 3, previous: null });
    const headings = lines(body).filter((x) => x.startsWith("### "));
    expect(headings).toEqual(HEADINGS);
    expect(lines(body).at(-1)).toBe(FOOTER);
  });

  it("fills each section from the spec", () => {
    const body = renderSpec(listed, 2);
    expect(body).toContain(`### Problem\n${spec.problem}`);
    expect(body).toContain("### Decisions for you\n1. Fail the job, or only warn, on a docs-only change?");
    expect(body).toContain(
      "### Done when\n- A CI job fails when a file is outside the allowed paths.\n- The job runs on every pull request.",
    );
    expect(body).toContain("### In scope\n- The CI check.");
    expect(body).toContain("### Out of scope\n- The review agent.");
    expect(body).toContain("- `.github/workflows/`\n- `docs/ci.md`");
    expect(body).toContain("`.github/workflows/scope.yml`");
    expect(body).toContain("### Risk\nTier 2: A small CI change.");
    expect(body).not.toContain("Not included");
  });

  it("renders an older output's single scope text under Scope", () => {
    const body = renderSpec(spec, 2);
    expect(body).toContain("### Scope\nOnly the CI check. Not the review agent.");
    expect(body).not.toContain("### Out of scope");
  });

  it("shows at most 10 done criteria; the rest go in a collapsed block", () => {
    const done = Array.from({ length: 13 }, (_, i) => `Criterion ${i + 1} holds.`);
    const body = renderSpec({ ...spec, done_criteria: done }, 2);
    const section = body.slice(body.indexOf("### Done when"), body.indexOf("### Scope"));
    const visible = section.slice(0, section.indexOf("<details>"));
    expect(visible.match(/^- /gm)).toHaveLength(10);
    expect(section).toContain("<details><summary>3 more done criteria</summary>");
    expect(section).toContain("- Criterion 13 holds.");
    expect(renderSpec(spec, 2)).not.toContain("more done criteria");
  });

  it("shows at most 5 decision lines, the tier raise first", () => {
    const decisions = Array.from({ length: 6 }, (_, i) => `Question ${i + 1}?`);
    const body = renderSpec({ ...listed, decisions }, 4, { floor: 4, previous: null });
    const section = body.slice(body.indexOf("### Decisions for you"), body.indexOf("### Done when"));
    expect(section).toContain("### Decisions for you\n- Tier raised from 2 to 4 because a path is under a floor.\n1. Question 1?");
    expect(section.slice(0, section.indexOf("<details>")).match(/^(- |\d+\. )/gm)).toHaveLength(5);
    expect(section).toContain("6. Question 6?");
    expect(section).toContain("<details><summary>2 more</summary>");
  });

  it("omits Decisions for you when the tier was not raised and triage named none", () => {
    expect(renderSpec(spec, 2)).not.toContain("Decisions for you");
    expect(renderSpec(spec, 2, { floor: 2, previous: null })).not.toContain("Decisions for you");
  });

  it("names a previous tier as the reason when no floor applies", () => {
    expect(renderSpec(spec, 3, { floor: null, previous: 3 })).toContain(
      "- Tier raised from 2 to 3 because the work item already had tier 3, and a tier is never lowered.",
    );
  });

  it("drops What changes when it repeats the done list, and folds it otherwise", () => {
    const repeat = { ...spec, desired_output: "A CI job that fails on a file outside the allowed paths, on every pull request." };
    expect(renderSpec(repeat, 2)).not.toContain("What the PR contains");
    const body = renderSpec(spec, 2);
    expect(body).toContain("<details><summary>What the PR contains</summary>\n\nA workflow file and a short note in the docs.");
    expect(body).not.toContain("### What changes");
    expect(repeatsDone("", spec.done_criteria)).toBe(true);
  });

  it("handles an empty files_to_change", () => {
    const body = renderSpec({ ...spec, files_to_change: [] }, 2);
    expect(body).not.toContain("Expected to change:");
    expect(lines(body).at(-1)).toBe(FOOTER);
  });
});
