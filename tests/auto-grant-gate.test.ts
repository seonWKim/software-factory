import { describe, expect, it } from "vitest";
import { AUTO_GRANT, GATE_GRANT } from "../src/controller/units/run-results/auto-grant.js";
import { gatePathsOnly } from "../src/core/auto-grant.js";
import { system } from "./helpers/store.js";
import { TESTS, askFor, done, factory } from "./helpers/auto-grant-fixture.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// The gate grant (design 03-risk, owner decision 2026-12-05): an implement run's ask for annotated gate files on a
// tier 3 or above item is granted by the controller, at most 3 gate files per item, counted apart from the
// once-per-item grant. Guard code, permission and tool definitions, prompts and tests/architecture/ always wait.

const NOTE = "// @companion-of store-read: add the read here.\n";
const KERNEL = "src/controller/units/kernel.ts";
const GATES = ["src/controller/units/a.ts", "src/controller/units/b.ts", "src/controller/units/c.ts", "src/controller/units/d.ts"];
const NEVER = [
  "src/impl/secrets/env-secret-store.ts", "src/impl/egress/pattern-egress-scanner.ts", "src/impl/broker/passport-broker.ts",
  "src/impl/grant/grants.ts", "src/worker/tools/shell.ts", "src/shared/tools/glob.ts", "prompts/implement.md", "tests/architecture/ratchet.test.ts",
];
/** The base branch with every path above annotated, and one gate file that is not. */
const files = Object.fromEntries([KERNEL, ...GATES, ...NEVER].map((p) => [p, `export {};\n${NOTE}`]));
const PLAIN = "src/compose.ts";
files[PLAIN] = "export {};\n";

const waits = { blocked_on: "human", blocked_reason: "agent_needs_human" };
const gateGrants = async (f: Awaited<ReturnType<typeof factory>>) => (await f.grants()).filter((g) => g.detail?.[GATE_GRANT] === true);

describe("the gate grant", () => {
  it("grants a tier-3 item's ask for an annotated registry file; the merge still waits for the owner", async () => {
    const f = await factory((n) => (n === 1 ? askFor([KERNEL]) : done), { tier: 3, files });
    await f.approve();
    await f.step();
    const grants = await gateGrants(f);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ actor: { kind: "system", id: "system:controller" }, detail: { added_paths: JSON.stringify([KERNEL]), [AUTO_GRANT]: true, [GATE_GRANT]: true } });
    expect((await f.item()).allowed_paths).toContain(KERNEL);
    expect(await f.item()).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending", merge_sha: null });
    expect(f.comments("needs-human")).toEqual([]);
  });

  it("writes an auto_grant Activity row and an item comment naming the granted files", async () => {
    const f = await factory((n) => (n === 1 ? askFor([KERNEL, GATES[0]!]) : done), { tier: 3, files });
    await f.approve();
    await f.step();
    const [comment] = f.comments("auto-grant");
    expect(comment!.body).toContain("## Factory: gate files granted automatically");
    expect(comment!.body).toContain(`\`${KERNEL}\``);
    expect(comment!.body).toContain(`\`${GATES[0]}\``);
    const rows = await f.store.listActivity({ kind: "auto_grant" });
    const it1 = await f.item();
    expect(rows).toEqual([expect.objectContaining({ subject: it1.id, outcome: "granted" })]);
    expect(rows[0]!.reason).toContain(KERNEL);
    expect(rows[0]!.reason).toContain(GATES[0]!);
  });

  it("a tier-2 item's ask for an annotated gate file waits for the owner", async () => {
    const f = await factory((n) => (n === 1 ? askFor([KERNEL]) : done), { tier: 2, files });
    await f.approve();
    await f.step();
    expect(await f.grants()).toEqual([]);
    expect(await f.item()).toMatchObject(waits);
  });

  it("an ask for a gate file with no annotation waits for the owner", async () => {
    const f = await factory((n) => (n === 1 ? askFor([PLAIN]) : done), { tier: 3, files });
    await f.approve();
    await f.step();
    expect(await f.grants()).toEqual([]);
    expect(await f.item()).toMatchObject(waits);
  });

  it.each([["a guard file", "src/impl/broker/passport-broker.ts"], ["a prompt", "prompts/implement.md"]])("an ask for %s waits for the owner, even annotated on a tier-4 item", async (_, path) => {
    const f = await factory((n) => (n === 1 ? askFor([path]) : done), { tier: 4, files });
    await f.approve();
    await f.step();
    expect(await f.grants()).toEqual([]);
    expect(await f.item()).toMatchObject(waits);
  });

  it("guard code, permission and tool definitions, prompts and tests/architecture/ are never gate-grantable", () => {
    for (const p of NEVER) expect(gatePathsOnly([p]), p).toBe(false);
    expect(gatePathsOnly([KERNEL, NEVER[0]!])).toBe(false);
    expect(gatePathsOnly(["src/controller/CLAUDE.md"])).toBe(false);
    expect(gatePathsOnly(["src/controller/"])).toBe(false);
    expect(gatePathsOnly(["src/ui/plain.ts"])).toBe(false); // not on the gate list: the ordinary grant's
    expect(gatePathsOnly([KERNEL, "src/compose.ts", "src/core/settings.ts"])).toBe(true);
  });
});

describe("the gate grant's count per item", () => {
  it("counts the gate files of earlier gate grants: a grant that would pass 3 waits for the owner", async () => {
    const f = await factory((n) => (n === 1 ? askFor(GATES.slice(0, 2)) : n === 2 ? askFor(GATES.slice(2, 4)) : done), { tier: 3, files });
    await f.approve();
    await f.step();
    expect(await gateGrants(f)).toHaveLength(1);
    expect(await f.item()).toMatchObject(waits);
  });

  it("a later ask that keeps the item at 3 gate files is granted too", async () => {
    const f = await factory((n) => (n === 1 ? askFor(GATES.slice(0, 2)) : n === 2 ? askFor([GATES[2]!]) : done), { tier: 3, files });
    await f.approve();
    await f.step();
    expect((await gateGrants(f)).map((g) => g.detail!.added_paths)).toEqual([JSON.stringify(GATES.slice(0, 2)), JSON.stringify([GATES[2]])]);
    expect(await f.item()).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
  });

  it("a fourth gate file in one ask waits for the owner", async () => {
    const f = await factory((n) => (n === 1 ? askFor(GATES) : done), { tier: 3, files });
    await f.approve();
    await f.step();
    expect(await f.grants()).toEqual([]);
    expect(await f.item()).toMatchObject(waits);
  });

  it("does not use up the item's one ordinary grant", async () => {
    const f = await factory((n) => (n === 1 ? askFor([KERNEL]) : n === 2 ? askFor(TESTS) : done), { tier: 3, files });
    await f.approve();
    await f.step();
    expect((await f.grants()).map((g) => g.detail![GATE_GRANT] === true)).toEqual([true, false]);
    expect(await f.item()).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
  });
});

describe("the merge review", () => {
  it("lists each gate grant on the item", async () => {
    const f = await factory((n) => (n === 1 ? askFor([KERNEL]) : n === 2 ? askFor([GATES[0]!]) : done), { tier: 3, files });
    await f.approve();
    await f.step();
    const it1 = await f.item();
    const moved = await f.store.transition({
      id: it1.id, expected_version: it1.version, actor: system, reason: "test_setup", patch: {},
      enqueue: { kind: "merge-check", idempotency_key: "mc-1", input: { merge_check: { base_ref: "main", branches: [`factory/${it1.id}`] } } },
    });
    if (!moved.ok) throw new Error("setup");
    await requestThenTick(f.store, f.clock, () => f.worker.tick());
    const [run] = await f.runs("merge-check");
    const implement = (await f.runs("implement")).map((r) => r.id);
    expect(run!.outcome).toMatchObject({
      status: "succeeded",
      data: { gate_grants: [{ run_id: implement[0], paths: [KERNEL] }, { run_id: implement[1], paths: [GATES[0]] }] },
    });
  });
});
