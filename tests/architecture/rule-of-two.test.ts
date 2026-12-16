import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { isGatePath } from "../../src/core/improver.js";
import { MODEL_RUN_KINDS } from "../../src/shared/model-choice.js";
import { READ_TOOLS, WRITE_TOOLS } from "../../src/worker/index.js";
import { ROUTINE_TOOLS } from "../../src/worker/support.js";
import { ROLES_DIR, type RoleCatalog, loadRoles, rolesShortOfGolden } from "../../src/runtime/index.js";
import { type RoleDescriptor, approvalRefusal, defineRole, roleProblems, ruleOfTwoRefusal } from "../../src/shared/role.js";
import { AUTO_ACTOR } from "../../src/shared/policy.js";
import type { UserId } from "../../src/shared/types.js";
import { personApproved } from "../../src/controller/units/transitions/transitions.unit.js";
import { REPO, ratchet } from "./lib.js";

// RFC 0015 §8, §9 rule-of-two: every role declares its three facts; no autonomous role holds all three; no role
// approves what it proposes, and no principal approves its own proposal; role files sit on the gate list, so
// their facts change only by an owner merge; each role ships its golden cases (ratchet: today's shortfalls).

let roles: RoleCatalog;
beforeAll(async () => {
  roles = await loadRoles();
});

const BASE: Omit<RoleDescriptor, "kind"> = {
  name: "x",
  prompt: null,
  tools: [],
  autonomous: true,
  rule_of_two: { untrusted_input: true, sensitive_access: true, external_effect: false },
  proposes: ["change"],
  approves: [],
  golden: { min_cases: 1 },
};

const names = (t: readonly { name: string }[]) => t.map((x) => x.name);

describe("rule-of-two", () => {
  it("every role is well formed, at src/worker/roles/<name>.role.ts, on the gate list", () => {
    const bad: string[] = [];
    for (const { file, descriptor: r } of roles.entries) {
      bad.push(...roleProblems(r));
      if (file !== join("worker", "roles", `${r.name}.role.ts`)) bad.push(`${file}: expected src/worker/roles/${r.name}.role.ts`);
      if (!isGatePath(`src/${file}`)) bad.push(`src/${file}: not on the gate list (PROTECTED_PATHS.permissions)`);
      if (r.prompt !== null && !existsSync(join(REPO, "prompts", r.prompt))) bad.push(`${r.name}: prompts/${r.prompt} does not exist`);
    }
    expect(bad).toEqual([]);
  });

  it("covers every agent run kind with the tools the worker gives it", () => {
    // review-confirm is a step role inside the review run (design 04-agents), not a run kind of its own. The judge is a
    // run kind whose class the runner pins (design 04-split-specs), so model_by does not list it.
    const steps = ["review-confirm"], pinned = ["judge"];
    expect(roles.all().map((r) => r.name).filter((n) => !steps.includes(n) && !pinned.includes(n))).toEqual([...MODEL_RUN_KINDS].sort());
    for (const s of [...steps, ...pinned]) expect(roles.get(s), s).not.toBeNull();
    // Read-only roles: the read set, and for a routine the read set plus Browse (GET of the owner-set URL only).
    const readOnly: Record<string, readonly { name: string; capability: string }[]> = { routine: ROUTINE_TOOLS };
    for (const n of ["triage", ...steps, ...pinned]) readOnly[n] = READ_TOOLS;
    // Implement also names Browser (design 05-browser), a read tool built per run only while a browser backend is selected.
    const extra: Record<string, readonly string[]> = { implement: ["Browser"] };
    for (const r of roles.all()) expect(r.tools, r.name).toEqual([...names(readOnly[r.name] ?? WRITE_TOOLS), ...(extra[r.name] ?? [])]);
  });

  it("the read-only branch accepts the routine role: read tools only, no external effect, autonomous", () => {
    const routine = roles.get("routine")!;
    expect(routine).not.toBeNull();
    expect(routine.prompt).toBe("routine.md");
    expect(routine.tools).toEqual(names(ROUTINE_TOOLS));
    expect(ROUTINE_TOOLS.every((t) => t.capability === "read")).toBe(true);
    expect(routine.rule_of_two.external_effect).toBe(false);
    expect(routine.autonomous).toBe(true);
    expect(routine.approves).toEqual([]);
    expect(ruleOfTwoRefusal(routine, { person_approved: false })).toBeNull();
  });

  it("refuses an autonomous role with all three facts, a missing fact, and a role that approves what it proposes", () => {
    expect(() => defineRole({ ...BASE, rule_of_two: { untrusted_input: true, sensitive_access: true, external_effect: true } })).toThrow(/autonomous role holds/);
    expect(() => defineRole({ ...BASE, autonomous: false, rule_of_two: { untrusted_input: true, sensitive_access: true, external_effect: true } })).not.toThrow();
    expect(() => defineRole({ ...BASE, rule_of_two: { untrusted_input: true, sensitive_access: true } as never })).toThrow(/external_effect must be declared/);
    expect(() => defineRole({ ...BASE, approves: ["change"] })).toThrow(/proposes and approves change/);
    expect(() => defineRole({ ...BASE, golden: { min_cases: 0 } })).toThrow(/golden case/);
  });

  it("a role with all three facts runs only after a person approved its input", () => {
    const holding = roles.all().filter((r) => r.rule_of_two.untrusted_input && r.rule_of_two.sensitive_access && r.rule_of_two.external_effect);
    expect(holding.map((r) => r.name).sort()).toEqual(["implement", "resolve"]);
    for (const r of holding) {
      expect(r.autonomous, r.name).toBe(false);
      expect(ruleOfTwoRefusal(r, { person_approved: false }), r.name).toMatch(/^rule_of_two:/);
      expect(ruleOfTwoRefusal(r, { person_approved: true }), r.name).toBeNull();
    }
    expect(ruleOfTwoRefusal(roles.get("review")!, { person_approved: false })).toBeNull();
  });

  it("a person approved an item when the newest approval by a person or auto mode is a person's", () => {
    const auto = { actor: { kind: "system" as const, id: AUTO_ACTOR } };
    const person = { actor: { kind: "user" as const, id: "local:owner" as UserId } };
    const controller = { actor: { kind: "system" as const, id: "system:controller" } };
    // Manual mode: no auto approval, so the dials, a standing rule or a parent's approval run as before.
    expect(personApproved([controller])).toBe(true);
    expect(personApproved([auto])).toBe(false);
    expect(personApproved([auto, controller])).toBe(false);
    // A person's /approve after auto mode's covers the item's later retries by the controller.
    expect(personApproved([auto, person, controller])).toBe(true);
    // Auto mode approving a new spec after a person's /revise needs a person again.
    expect(personApproved([person, auto])).toBe(false);
  });

  it("no role approves what it proposes, and no principal approves its own proposal", () => {
    const get = (n: string) => roles.get(n);
    const implement = { role: "implement", principal: "run:r1" };
    expect(approvalRefusal("change", implement, { role: "review", principal: "run:r2" }, get)).toBeNull();
    expect(approvalRefusal("change", implement, { role: "implement", principal: "run:r3" }, get)).toMatch(/proposed this change/);
    expect(approvalRefusal("change", implement, { role: "review", principal: "run:r1" }, get)).toMatch(/proposed this change/);
    expect(approvalRefusal("change", implement, { role: "triage", principal: "run:r4" }, get)).toMatch(/does not approve a change/);
    expect(approvalRefusal("spec", { role: "triage", principal: "run:r5" }, { role: "person", principal: "local:owner" }, get)).toBeNull();
    for (const r of roles.all()) for (const a of r.approves) expect(r.proposes, r.name).not.toContain(a);
  });

  it("each role ships its golden cases (ratchet)", () => {
    const short = rolesShortOfGolden(roles, join(REPO, ROLES_DIR));
    ratchet("rule-of-two", short.map((s) => `golden-cases-missing|worker/roles/${s.role}.role.ts|${s.role}`));
  });
});
