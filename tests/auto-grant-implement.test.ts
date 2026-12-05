import { describe, expect, it } from "vitest";
import { AUTO_GRANT } from "../src/controller/units/run-results/auto-grant.js";
import { testPathsOnly } from "../src/core/auto-grant.js";
import { failingTestFiles } from "../src/shared/checks.js";
import { NEEDS_HUMAN_MAX_CHARS, NEEDS_HUMAN_MAX_PATHS } from "../src/shared/outputs.js";
import { isCovered } from "../src/shared/policy.js";
import { conflictAsk } from "../src/worker/runs/implement/conflict-ask.js";
import { triageSpec } from "./helpers/fakes/config.js";
import { DEFAULT_TEST_GLOBS, MANY, RATCHET, TESTS, askFor, done, factory } from "./helpers/auto-grant-fixture.js";

// An implement run's needs-human ask for test paths only is granted once without the owner (design 05-restarts,
// 2026-11-15): the owner's `/retry +paths` transition, applied by the controller with the system actor.

describe("an implement run that misses a few ordinary files", () => {
  it("gets them once by a system /retry +paths, with a comment that says a few files were granted", async () => {
    const files = ["web/src/i18n/en/shell.ts", TESTS[0]!];
    const f = await factory((n) => (n === 1 ? askFor(files) : done));
    await f.approve();
    await f.step();
    const grants = await f.grants();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ actor: { kind: "system", id: "system:controller" }, detail: { added_paths: JSON.stringify(files), [AUTO_GRANT]: true } });
    expect(String(grants[0]!.detail!.note)).toContain("granted automatically because the ask named a few ordinary files");
    expect((await f.item()).allowed_paths).toEqual([...triageSpec.allowed_paths, ...files]);
    expect(f.comments("auto-grant")[0]!.body).toContain("## Factory: files granted automatically");
    expect(f.comments("needs-human")).toEqual([]);
    expect(await f.item()).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
  });

  it("with auto_grant_test_paths off, a few ordinary files wait for the owner", async () => {
    const f = await factory((n) => (n === 1 ? askFor(["web/src/i18n/en/shell.ts"]) : done));
    await f.store.setSettingOverride({ key: "auto_grant_test_paths", project: "", value: "false", actor: "local:owner" });
    await f.approve();
    await f.step();
    expect(await f.grants()).toEqual([]);
    expect(await f.item()).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human" });
  });
});

describe("an implement run that asks only for test paths", () => {
  it("leads to one system /retry +paths with those paths: the item does not wait on the owner", async () => {
    const f = await factory((n) => (n === 1 ? askFor(TESTS) : done));
    await f.approve();
    await f.step();
    const grants = await f.grants();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ actor: { kind: "system", id: "system:controller" }, detail: { added_paths: JSON.stringify(TESTS), [AUTO_GRANT]: true } });
    expect(String(grants[0]!.detail!.note)).toContain("granted automatically because the ask named test paths only");
    expect((await f.item()).allowed_paths).toEqual([...triageSpec.allowed_paths, ...TESTS]);
    expect(await f.runs("implement")).toHaveLength(2);
    expect((await f.changes()).map((ch) => ch.reason)).not.toContain("agent_needs_human");
    expect(f.comments("needs-human")).toEqual([]);
    expect(await f.item()).toMatchObject({ stage: "REVIEW", blocked_reason: "merge_pending" });
  });

  it("names the granted paths in the thread comment and the run log, and says they were granted automatically", async () => {
    const f = await factory((n) => (n === 1 ? askFor(TESTS) : done));
    await f.approve();
    await f.step();
    const [comment] = f.comments("auto-grant");
    expect(comment!.body).toContain(`/retry +paths ${TESTS.join(" ")}`);
    expect(comment!.body).toContain("Granted automatically because the ask named test paths only");
    for (const p of TESTS) expect(comment!.body).toContain(`\`${p}\``);
    const line = f.log.lines.find((l) => l.msg.includes("granted automatically because the ask named test paths only"));
    expect(line?.fields).toMatchObject({ paths: TESTS.join(" ") });
  });

  it("a request with too many ordinary files, a folder or a gate-list path posts the owner comment and blocks on the human as before", async () => {
    for (const paths of [MANY, ["src/ui/"], ["tests/architecture/settings-monotonic.test.ts"], ["prompts/review.test.md"], ["tests/CLAUDE.md"], ["tests/AGENTS.md"]]) {
      const f = await factory(() => askFor(paths));
      await f.approve();
      await f.step();
      expect(await f.item(), paths.join(" ")).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human" });
      expect(await f.grants(), paths.join(" ")).toEqual([]);
      expect(f.comments("needs-human"), paths.join(" ")).toHaveLength(1);
      expect(f.comments("needs-human")[0]!.body).toContain(`/retry +paths ${paths.join(" ")}`);
      expect(f.comments("auto-grant")).toEqual([]);
    }
  });

  it("a second request on the same item, after an automatic grant, blocks on the human as before", async () => {
    const f = await factory((n) => (n === 1 ? askFor(TESTS) : askFor(["tests/ui-shortcuts.test.tsx"])));
    await f.approve();
    await f.step();
    expect(await f.grants()).toHaveLength(1);
    expect(await f.item()).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human" });
    expect(f.comments("needs-human")).toHaveLength(1);
    expect(f.comments("needs-human")[0]!.body).toContain("/retry +paths tests/ui-shortcuts.test.tsx");
    expect(await f.runs("implement")).toHaveLength(2);
  });

  it("two workers handling the same request produce one retry; the second is refused by the version fence and queues no second run", async () => {
    const f = await factory((n) => (n === 1 ? askFor(TESTS) : done));
    const before = await f.approve();
    expect(await f.worker.tick()).toBe(true);
    const [run] = await f.runs("implement");
    expect(run).toMatchObject({ status: "succeeded", acknowledged_at: null });
    const other = f.controller();
    await Promise.all([f.c.applyRun(run!), other.applyRun(run!)]);
    expect(await f.grants()).toHaveLength(1);
    expect((await f.runs("implement")).filter((r) => r.status === "queued")).toHaveLength(1);
    expect((await f.item()).version).toBe(before.version + 1);
    expect(f.comments("auto-grant")).toHaveLength(1);
    expect(f.comments("needs-human")).toEqual([]);
    // Applied once more (a later tick on either worker): the grant is stored, so nothing changes.
    await other.applyRun({ ...run!, acknowledged_at: null });
    expect((await f.item()).version).toBe(before.version + 1);
  });

  it("counts a covered-path requeue as the item's one automatic action: a later test-path ask waits for the owner", async () => {
    const f = await factory((n) => (n === 1 ? askFor([RATCHET]) : askFor(TESTS)));
    await f.approve();
    await f.step();
    expect(await f.grants()).toHaveLength(1);
    expect(await f.item()).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human", allowed_paths: triageSpec.allowed_paths });
    expect(f.comments("needs-human")[0]!.body).toContain(`/retry +paths ${TESTS.join(" ")}`);
  });

  it("counts the grant from stored state changes: a new controller on the same store does not repeat it", async () => {
    const f = await factory((n) => (n === 1 ? askFor(TESTS) : askFor(TESTS)));
    await f.approve();
    expect(await f.worker.tick()).toBe(true);
    await f.c.tickRuns();
    expect(await f.grants()).toHaveLength(1);
    f.restart();
    await f.step();
    expect(f.calls()).toBe(2);
    expect(await f.grants()).toHaveLength(1);
    expect(await f.item()).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human" });
    expect(f.comments("needs-human")).toHaveLength(1);
  });
});

// A conflict resolution whose checks failed only on test files outside allowed_paths ends in the sync step's ask
// (design 05-merge-conflict, 2026-11-18): the same once-only grant applies to it.
describe("an implement run whose conflict resolution failed only on out-of-scope test files", () => {
  const conflictFor = (files: readonly string[]) => {
    const tail = files.map((f) => ` FAIL  ${f} > keeps a`).join("\n");
    const rules = {
      failingTestFiles, covered: (p: string) => isCovered(p, triageSpec.allowed_paths), grantable: (ps: readonly string[]) => testPathsOnly(ps, DEFAULT_TEST_GLOBS),
      maxPaths: NEEDS_HUMAN_MAX_PATHS, maxChars: NEEDS_HUMAN_MAX_CHARS,
    };
    return { output: { needs_human: conflictAsk({ command: ["npm", "test"], how: "exited 1", tail }, rules) } };
  };

  it("runs again once with the files granted; a second such ask waits for the owner", async () => {
    const f = await factory((n) => conflictFor(n === 1 ? TESTS : ["tests/ui-shortcuts.test.tsx"]));
    await f.approve();
    await f.step();
    const grants = await f.grants();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ actor: { kind: "system", id: "system:controller" }, detail: { added_paths: JSON.stringify(TESTS), [AUTO_GRANT]: true } });
    expect(await f.runs("implement")).toHaveLength(2);
    expect(f.comments("auto-grant")).toHaveLength(1);
    expect(await f.item()).toMatchObject({ blocked_on: "human", blocked_reason: "agent_needs_human", allowed_paths: [...triageSpec.allowed_paths, ...TESTS] });
    expect(f.comments("needs-human")).toHaveLength(1);
    expect(f.comments("needs-human")[0]!.body).toContain("/retry +paths tests/ui-shortcuts.test.tsx");
  });
});
