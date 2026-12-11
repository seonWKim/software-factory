import { describe, expect, it } from "vitest";
import { givenValues, missingAnswers, missingValues, specText } from "../src/shared/given-values.js";
import { parseTriage } from "../src/shared/outputs.js";
import { renderSpec } from "../src/shared/spec-comment.js";
import { LiveSettings, baseFromConfig } from "../src/core/settings.js";
import type { WorkItem } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { SourceEvent } from "../src/shared/source-adapter.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, issueRef, silent, triageSpec } from "./helpers/fakes/config.js";
import { pipeline } from "./helpers/harness.js";
import { claimNext } from "./helpers/bus-claim.js";
import { newStore } from "./helpers/store.js";

// Given values (design 04-agents.md): a request's exact values must reach the spec verbatim, else the spec waits.

const REQUEST = [
  "Use these colours on the dashboard:",
  "",
  "| Token | Light | Dark |",
  "|---|---|---|",
  "| `--surface` | #FFFFFF | #10141A |",
  "| `--accent` | #3B82F6 | #60A5FA |",
  "",
  "Run `npm run build:tokens` after. See issue #570.",
].join("\n");
const VALUES = ["#FFFFFF", "#10141A", "#3B82F6", "#60A5FA", "npm run build:tokens", "--surface", "--accent", "Token", "Light", "Dark"];
/** The table as triage is told to copy it: verbatim, under Given values. */
const KEPT = ["Change the dashboard colours.", "", "Given values:", "", ...REQUEST.split("\n").slice(2)].join("\n");
const DROPPED = KEPT.replace("#60A5FA", "a lighter blue");

describe("givenValues", () => {
  it("finds the hex colours, code spans and table cells, each once", () => {
    const found = givenValues(REQUEST);
    for (const v of VALUES) expect(found, v).toContain(v);
    expect(new Set(found).size).toBe(found.length);
  });

  it("takes no issue number for a colour, and no value from a fenced block but its hex colours", () => {
    const found = givenValues("Fixes #570 and #1234.\n\n```\n| a | b |\n|---|---|\n`x` #abc\n```\n");
    expect(found).toEqual(["#abc"]);
  });

  it("takes no file reference or ID from a code span, and still every other code span, a bare file name among them", () => {
    const refs = [
      "src/shared/given-values.ts",
      "src/x.ts:42",
      "src/x.ts:42-50",
      "docs/design/04-agents.md#L39",
      "wi_b4c769eba2cc4666ba09e0288d752f91",
      "run_0530e5dc",
      "al_17ef4867",
      "tk_b404619e-950e-4fd2-b981-df44d2b40b0b",
      "cmd_0123abcd",
      "pj_deadbeef01",
      "T-20261208-d5dd",
    ];
    const kept = ["message_style", "npm run build:tokens", "Upcoming 7 days", "given-values.ts", "wi_b96d", "src/shared", "scripts/x.sh --dry-run"];
    expect(givenValues([...refs, ...kept].map((v) => `See \`${v}\`.`).join("\n"))).toEqual(kept);
  });
});

describe("missingValues", () => {
  it("is empty for a spec that keeps every value of the request's table", () => {
    expect(missingValues(REQUEST, KEPT)).toEqual([]);
  });

  it("reports the value a spec drops", () => {
    expect(missingValues(REQUEST, DROPPED)).toEqual(["#60A5FA"]);
  });

  it("matches a hex colour in any letter case, other values exactly", () => {
    expect(missingValues(REQUEST, KEPT.toLowerCase())).not.toContain("#3B82F6");
    expect(missingValues(REQUEST, KEPT.toLowerCase())).toContain("Token");
  });

  it("is empty for a request with no given values", () => {
    expect(missingValues("Make the page faster.", "")).toEqual([]);
  });

  it("ignores the decision answer syntax, and still reports a real dropped value", () => {
    const request = "Answer with `N: <answer>` lines, e.g. `1: <answer>` or `N: answer`.";
    expect(givenValues(request)).toEqual([]);
    expect(missingValues(request, "")).toEqual([]);
    expect(missingValues(`${request} Use \`#60A5FA\`.`, "")).toEqual(["#60A5FA"]);
  });
});

describe("missingAnswers", () => {
  it("passes an answer the spec keeps verbatim, in any letter case and spacing", () => {
    expect(missingAnswers(["Upcoming 7 days"], "List the Upcoming 7 days.")).toEqual([]);
    expect(missingAnswers(["Upcoming 7 days"], "List the upcoming\n  7 DAYS.")).toEqual([]);
  });

  it("reports each answer the spec does not hold whole, by its decision number; no fuzzy match", () => {
    expect(missingAnswers(["Upcoming 7 days", "yes", "no link"], "Upcoming 7 events. yes.")).toEqual([
      { n: 1, answer: "Upcoming 7 days" },
      { n: 3, answer: "no link" },
    ]);
  });

  it("skips a decision with no answer", () => {
    expect(missingAnswers([null, ""], "")).toEqual([]);
  });
});

const spec = (problem: string) => {
  const p = parseTriage({ ...triageSpec, problem }, { max_diff_lines: 1500, max_diff_files: 40 });
  if (!p.ok) throw new Error(p.error);
  return p.value;
};

describe("specText", () => {
  it("holds the problem and the other fields the implementer gets", () => {
    const text = specText(spec(KEPT));
    expect(text).toContain("#60A5FA");
    expect(text).toContain(triageSpec.done_criteria[0]);
    expect(text).toContain(triageSpec.allowed_paths[0]);
  });
});

describe("the spec comment", () => {
  it("lists the missing values in their own section before the footer", () => {
    const body = renderSpec(spec(DROPPED), 2, {}, "THE FOOTER", { missing: ["#60A5FA"] });
    const section = body.indexOf("### Values from the request missing in the spec");
    expect(section).toBeGreaterThan(body.indexOf("### Risk"));
    expect(body.indexOf("- `#60A5FA`")).toBeGreaterThan(section);
    expect(body.indexOf("THE FOOTER")).toBeGreaterThan(body.indexOf("- `#60A5FA`"));
  });

  it("has no such section when nothing is missing", () => {
    expect(renderSpec(spec(KEPT), 2, {}, "F", { missing: [] })).not.toContain("missing in the spec");
  });
});

/** The pipeline with auto approval by tier (spec_gate_min_tier 3, the spec at tier 2), the request as the item's body. */
async function triaged(problem: string) {
  const f = await pipeline();
  f.runner.script.triage = () => ({ output: { ...triageSpec, problem } });
  f.source.queue.push({ kind: "item_requested", source: issueRef(1), requester: alice, title: "Colours", body: REQUEST });
  await f.controller.tickIntake();
  const created = (await f.store.getWorkItemBySource("github_issue", issueRef(1).id))!;
  await f.step();
  return { f, item: await f.item(created) };
}

describe("triage with a fake model", () => {
  it("is given the request's table and stores a spec whose text keeps every value", async () => {
    const { f, item } = await triaged(KEPT);
    const asked = f.runner.specs.find((s) => s.role === "triage")!.prompt;
    expect(asked).toContain("| `--accent` | #3B82F6 | #60A5FA |");
    expect(item.issue_text).toContain(REQUEST);
    const stored = [item.problem, ...(item.done_criteria ?? []), item.desired_output ?? "", item.scope ?? ""].join("\n");
    for (const v of VALUES) expect(stored, v).toContain(v);
    expect(missingValues(REQUEST, stored)).toEqual([]);
  });
});

describe("holding a spec that drops a value", () => {
  it("a spec that keeps every value is approved automatically as before", async () => {
    const { f, item } = await triaged(KEPT);
    expect(item.blocked_reason).not.toBe("spec_pending");
    expect(f.agentCalls("implement")).toBe(1);
  });

  it("a spec that drops one waits for /approve, names the value in the comment and the hold line, and /approve starts it", async () => {
    const { f, item } = await triaged(DROPPED);
    expect(item).toMatchObject({ stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" });
    expect(f.agentCalls("implement")).toBe(0);
    const comment = f.source.comments.find((c) => c.marker.startsWith("<!-- factory:spec"))!.body;
    expect(comment).toContain("### Values from the request missing in the spec");
    expect(comment).toMatch(/waits for `\/approve`, with no automatic or standing approval: .*`#60A5FA`/);

    f.source.queue.push({ kind: "spec_approved", source: item.source, comment_id: "c1", approver: alice, note: "" });
    await f.controller.tickIntake();
    await f.step();
    expect(f.agentCalls("implement")).toBe(1);
  });

  it("a standing rule does not approve it", async () => {
    // The spec gate at every tier (the test config's spec_gate_min_tier 1), so a tier 1 spec reaches the standing rule.
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    const source = new FakeSource();
    const settings = new LiveSettings({ config, base: baseFromConfig(config), source: store });
    const controller = new ControllerRole({
      store, source, forge: new FakeForge(source), auth: new FakeAuth(), clock, config, settings, log: silent, scanner: cleanScanner, repeated_failure_rule: false,
    });
    let n = 0;
    const send = async (e: SourceEvent) => {
      clock.advance(1000);
      source.queue.push(e);
      await controller.tickIntake();
    };
    const triage = async (problem: string): Promise<WorkItem> => {
      const src = issueRef(++n);
      await send({ kind: "item_requested", source: src, requester: alice, title: `t${n}`, body: REQUEST });
      const out = { ...triageSpec, problem, tier: 1, allowed_paths: ["docs/guide.md"], files_to_change: ["docs/guide.md"] };
      for (let run = await claimNext(store, clock, "w1", ["triage"]); run; run = await claimNext(store, clock, "w1", ["triage"])) {
        await store.completeRun(run.id, run.lease!.token, { status: "succeeded", summary: "s", data: { spec: out, tokens: 10 } });
      }
      clock.advance(1000);
      await controller.tickRuns();
      return (await store.getWorkItemBySource("github_issue", src.id))!;
    };
    const host = await triage(KEPT);
    await send({ kind: "standing_requested", source: host.source, comment_id: "s1", requester: alice, args: "accept spec-t1" });
    expect((await store.listStandingRules()).find((r) => r.gate === "spec" && r.tier === 1)?.enabled).toBe(true);

    expect((await triage(KEPT)).stage).toBe("RUNNING");
    const dropped = await triage(DROPPED);
    expect(dropped).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
  });
});
