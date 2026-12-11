import { describe, expect, it } from "vitest";
import { AUTO_GRANT } from "../src/controller/units/run-results/auto-grant.js";
import { triageSpec, config } from "./helpers/fakes/config.js";
import { RATCHET, askFor, done, factory } from "./helpers/auto-grant-fixture.js";

// An implement run's needs-human ask that names only paths the factory already allows (design 05-restarts,
// 2026-11-16): a ratchet list, or a path under allowed_paths. Requeued by the controller, no person asked.
describe("an implement run that asks only for paths already allowed", () => {
  it("is requeued once with the system actor: no hold, no owner comment asking for /retry", async () => {
    const f = await factory((n) => (n === 1 ? askFor([RATCHET]) : done));
    await f.approve();
    await f.step();
    const grants = await f.grants();
    expect(grants).toHaveLength(1);
    expect(grants[0]!.actor).toEqual({ kind: "system", id: "system:controller" });
    expect(String(grants[0]!.detail!.note)).toContain(`already allowed: ${RATCHET}`);
    expect((await f.changes()).map((ch) => ch.reason)).not.toContain("agent_needs_human");
    expect(f.comments("needs-human")).toEqual([]);
    expect(f.bodies().every((b) => !b.includes("/retry +paths"))).toBe(true);
    expect(await f.runs("implement")).toHaveLength(2);
    expect(await f.item()).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
  });

  it("changes no allowed_paths and records the stopped run and the automatic marker", async () => {
    const f = await factory((n) => (n === 1 ? askFor([RATCHET, triageSpec.files_to_change[0]!]) : done));
    await f.approve();
    await f.step();
    const [first] = await f.runs("implement");
    const [grant] = await f.grants();
    expect(grant!.detail).toMatchObject({ run_id: first!.id, [AUTO_GRANT]: true });
    expect(grant!.detail!.added_paths).toBeUndefined();
    expect(grant!.changes.allowed_paths).toBeUndefined();
    expect((await f.item()).allowed_paths).toEqual(triageSpec.allowed_paths);
    expect(f.comments("auto-grant")[0]!.body).toContain(`already allowed: ${RATCHET}`);
  });

  it("an ask that also names an uncovered gate-list path goes to the owner, whose reply names only that path", async () => {
    const f = await factory(() => askFor([RATCHET, "src/shared/policy.ts"]));
    await f.approve();
    await f.step();
    expect(await f.item()).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human" });
    expect(await f.grants()).toEqual([]);
    const [ask] = f.comments("needs-human");
    expect(ask!.body).toContain("```\n/retry +paths src/shared/policy.ts\n```");
  });

  it("is requeued up to three times per item; a fourth covered-only ask holds on agent_needs_human", async () => {
    const f = await factory(() => askFor([RATCHET]));
    await f.approve();
    await f.step();
    expect(await f.grants()).toHaveLength(3);
    expect(f.comments("auto-grant")).toHaveLength(3);
    expect(await f.item()).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human" });
    expect(f.comments("needs-human")).toHaveLength(1);
    expect(await f.runs("implement")).toHaveLength(4);
  });

  it("follows auto_grant_test_paths: switched off, globally or for the project, the ask waits for the owner", async () => {
    for (const project of ["", config.project.key]) {
      const f = await factory(() => askFor([RATCHET]));
      if (project) await f.store.setSettingOverride({ key: "auto_grant_test_paths", project: "", value: "true", actor: "local:owner" });
      await f.store.setSettingOverride({ key: "auto_grant_test_paths", project, value: "false", actor: "local:owner" });
      await f.approve();
      await f.step();
      expect(await f.grants(), project).toEqual([]);
      expect(await f.item(), project).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human" });
      expect(f.comments("needs-human"), project).toHaveLength(1);
    }
  });
});
