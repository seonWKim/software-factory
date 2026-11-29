// The skill evals' capabilities (design 04-skill-evals, 09-dashboard-evals): the skills with suites and Edit test set's
// write. The handlers stay in src/ui/evals-api.ts; each run calls the one its hand-wired route calls (src/api/legacy.ts),
// through a dynamic import. The per-skill reads (/api/v1/evals/<skill>/runs, grid, compare, suite, calibration, versions and
// diff) and a skill's run are path patterns of their own.
import { type Declared, declare } from "../registry.js";
import { type Answer, wiredGet, wiredPost } from "../legacy.js";
import { array, integer, jsonObject, object, optional, string } from "../schema.js";

const OUT = jsonObject();

export const EVALS: readonly Declared[] = [
  declare({
    id: "evals.list", area: "evals", permission: "read", method: "GET", path: "/api/v1/evals",
    description: "The skills that have an eval suite, sorted, the skill versions held for the owner and why starter drafts are off (null: on).",
    input: object({}), output: OUT,
    run: wiredGet(async (d) => (await import("../../ui/evals-api.js")).readEvalSuites(d)),
  }),
  declare({
    id: "evals.write", area: "evals", permission: "owner", method: "POST", path: "/api/v1/evals/write",
    description: "One test-set op through the CLI's rules (op: suite.add, suite.rename, suite.delete, case.add, case.edit, case.delete, case.try, import, version.settle, label.set, case.from_run, starter.draft or starter.accept), with the fields that op names: "
      + "skill, title, case, input, expected, model, run, replay, check, label, ref, version, decision, cases. 400 for a field the op lacks, 403 for anyone but the owner, 409 when the rules refuse.",
    input: object({
      op: string(), skill: optional(string()), title: optional(string()), case: optional(string()), input: optional(string()), expected: optional(string()), model: optional(string()),
      run: optional(string()), replay: optional(integer()), check: optional(string()), label: optional(string()), ref: optional(string()), version: optional(integer()),
      decision: optional(string()), cases: optional(array(jsonObject())),
    }), output: OUT,
    run: wiredPost((d) => d.pauses !== undefined && d.evals !== undefined, async (d, i: Answer) => {
      const { writeEvals } = await import("../../ui/evals-api.js"), { liveEvalSource } = await import("../../runtime/live-eval-source.js");
      return writeEvals(d, d.evals!, d.pauses!, i, liveEvalSource);
    }),
  }),
];
