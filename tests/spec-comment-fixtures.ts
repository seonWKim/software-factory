import { type TriageOutput, scopeText } from "../src/shared/outputs.js";

export const IN_SHORT =
  "AS-IS: a pull request can change any file and nothing stops it.\nTO-BE: CI fails when a pull request changes a file outside its scope.";

export const spec: TriageOutput = {
  in_short: IN_SHORT,
  problem:
    "Pull requests can touch files outside their scope. Nothing checks it today. The worker trusts src/core/worker.ts line 40 blindly.",
  done_criteria: ["A CI job fails when a file is outside the allowed paths.", "The job runs on every pull request."],
  desired_output: "A workflow file and a short note in the docs.",
  scope: "Only the CI check. Not the review agent.",
  allowed_paths: [".github/workflows/", "docs/ci.md"],
  files_to_change: [".github/workflows/scope.yml", "docs/ci.md"],
  tier: 2,
  tier_reason: "A small CI change.",
  estimated_lines: 60,
  estimated_files: 2,
};

export const HEADINGS = [
  "### In short (AS-IS → TO-BE)", "### Problem", "### Decisions for you", "### Done when", "### In scope", "### Out of scope", "### Files", "### Risk",
];
export const FOOTER =
  "Reply `/approve` to start implementation, `/reject <reason>` to close, or `/revise <feedback>` to get a new spec.";

/** A triage answer in the current shape: separate scope lists and decisions. */
export const listed: TriageOutput = {
  ...spec,
  in_scope: ["The CI check."],
  out_of_scope: ["The review agent."],
  scope: scopeText(["The CI check."], ["The review agent."]),
  decisions: ["Fail the job, or only warn, on a docs-only change?"],
};

export function lines(body: string): string[] {
  return body.split("\n");
}
