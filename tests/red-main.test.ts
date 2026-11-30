import { describe, expect, it } from "vitest";
import { AUTO_ACTOR } from "../src/core/policy.js";
import type { WorkItemId } from "../src/core/types.js";
import { ME, UI_CHANGE, autoFactory, commitIn, git, stopped } from "./helpers/classifier.js";

/** The red main resolves itself once the checks pass again on a tip that descends from it (design 03-risk). */
describe("red main: main green again", { timeout: 60_000 }, () => {
  // The UI check fails on a tree holding BROKEN, except on the merge check's merged commit.
  const uiCheck = { command: ["sh", "-c", "git log -1 --format=%s | grep -q '(merge check)$' && exit 0; if git grep -q BROKEN; then echo 'FAIL  tests/broken.test.ts > is green'; exit 1; fi"], paths: ["web/"] };
  type F = Awaited<ReturnType<typeof autoFactory>>;
  const alerts = async (f: F, pattern: string) => (await f.store.listAlerts({ limit: 50 })).filter((a) => a.pattern === pattern);
  const open = async (f: F, pattern: string) => (await alerts(f, pattern)).filter((a) => a.dismissed_at === undefined || a.dismissed_at < a.created_at);

  /** Main turned red by a person's commit, then an automatic merge on it: red_main on tip A (the merge), auto stopped. */
  async function redOnA(): Promise<{ f: F; a: string; second: WorkItemId }> {
    const f = await autoFactory({ spec: UI_CHANGE, ui_check: uiCheck, change: (n) => `changed ${n}\n` });
    await f.setting("auto_merge_max_tier", 3);
    await f.mode("auto");
    const first = await f.create();
    await f.step();
    await f.approveRun(first);
    git(f.repo, "checkout", "--quiet", "main");
    commitIn(f.repo, { "notes/red.md": "BROKEN\n" }, "red by hand");
    git(f.repo, "checkout", "--quiet", "work");
    const second = await f.create();
    await f.step();
    await f.approveRun(second);
    const a = git(f.repo, "rev-parse", "main");
    expect((await open(f, "red_main")).map((x) => x.pattern_key)).toEqual([`red_main:${a}`]);
    await stopped(f, "red_main");
    return { f, a, second };
  }

  /** A person fixes main by hand: tip B, which descends from A. */
  function fixToB(f: F, a: string): string {
    git(f.repo, "checkout", "--quiet", "main");
    commitIn(f.repo, { "notes/red.md": "fixed\n" }, "fix by hand");
    git(f.repo, "checkout", "--quiet", "work");
    const b = git(f.repo, "rev-parse", "main");
    expect(git(f.repo, "merge-base", "--is-ancestor", a, b)).toBe("");
    return b;
  }

  it("a passing check on tip B, which descends from red tip A, resolves the red_main alarm and auto mode goes back on", async () => {
    const { f, a, second } = await redOnA();
    fixToB(f, a);
    await (await f.controller.unit("local-merge")).redMainCheck((await f.store.getWorkItem(second))!);
    expect(await open(f, "red_main")).toEqual([]);
    expect((await alerts(f, "red_main")).map((x) => x.pattern_key)).toContain(`red_main:${a}`);
    // The stop was the red main's: the mode is auto again, and its auto_stopped alarm is resolved.
    const rows = (await f.modeRows()).map((r) => [r.new_value, r.actor]);
    expect(rows[0]).toEqual(['"auto"', "system:controller"]);
    expect(rows[1]).toEqual(['"manual"', AUTO_ACTOR]);
    expect(await open(f, "auto_stopped")).toEqual([]);
    // The note names the passing check, on the fix item's thread.
    const action = (await f.store.db.all("SELECT delivered_ref FROM outbound_actions WHERE intent_key = ?", [`file_fix_item:red_main:${a}`]))[0];
    const fix = await f.store.getWorkItemBySource("local", String(action!.delivered_ref));
    const notes = await f.messages(fix!.id, `<!-- factory:red-main-resolved:${a}`);
    expect(notes.join("\n")).toContain(`the red-main check after the merge of ${second} passed`);
    // A second pass (another replica) changes nothing.
    const before = { alerts: await f.store.listAlerts({ limit: 50 }), modes: await f.modeRows() };
    await (await f.controller.unit("local-merge")).redMainCheck((await f.store.getWorkItem(second))!);
    expect(await f.store.listAlerts({ limit: 50 })).toEqual(before.alerts);
    expect(await f.modeRows()).toEqual(before.modes);
  });

  it("a person's merge whose merge check passes on a tip above A resolves the alarm", async () => {
    const { f, a } = await redOnA();
    fixToB(f, a);
    await f.mode("auto");
    await f.setting("auto_merge_max_tier", 0);
    const third = await f.create();
    await f.step();
    await f.approveRun(third);
    expect((await f.cli(ME, { action: "command", command: "merge", id: third, text: "" })).code).toBe(0);
    await f.step();
    expect(await f.store.getWorkItem(third)).toMatchObject({ stage: "CLOSED", close_reason: "completed" });
    expect(await open(f, "red_main")).toEqual([]);
  });

  it("a mode a person set after the stop is left as it is; the red_main alarm still resolves", async () => {
    const { f, a, second } = await redOnA();
    await f.mode("manual");
    fixToB(f, a);
    await (await f.controller.unit("local-merge")).redMainCheck((await f.store.getWorkItem(second))!);
    expect(await open(f, "red_main")).toEqual([]);
    expect((await f.modeRows())[0]).toMatchObject({ new_value: '"manual"', actor: ME });
    expect((await f.modeRows()).some((r) => r.actor === "system:controller")).toBe(false);
  });

  it("a tip that does not descend from A leaves the alarm open", async () => {
    const { f, a, second } = await redOnA();
    git(f.repo, "checkout", "--quiet", "-B", "main", `${a}^1`);
    commitIn(f.repo, { "notes/other.md": "elsewhere\n" }, "a side line");
    git(f.repo, "checkout", "--quiet", "work");
    await (await f.controller.unit("local-merge")).redMainCheck((await f.store.getWorkItem(second))!);
    expect((await open(f, "red_main")).map((x) => x.pattern_key)).toContain(`red_main:${a}`);
  });

  it("the fix item closing as already done with passing checks resolves the red_main alarm", async () => {
    const { f, a } = await redOnA();
    const action = (await f.store.db.all("SELECT delivered_ref FROM outbound_actions WHERE intent_key = ?", [`file_fix_item:red_main:${a}`]))[0];
    const fix = (await f.store.getWorkItemBySource("local", String(action!.delivered_ref)))!;
    await f.store.transition({
      id: fix.id, expected_version: fix.version, patch: { stage: "CLOSED", close_reason: "completed", blocked_on: "none", blocked_reason: null },
      actor: { kind: "system", id: "system:controller" }, reason: "already_done", detail: { checks: "passed" },
    });
    // The poll step (the role runs it each poll interval).
    await (await f.controller.unit("local-merge")).redMainFixedStep();
    expect(await open(f, "red_main")).toEqual([]);
    expect((await f.modeRows())[0]).toMatchObject({ new_value: '"auto"' });
    expect((await f.messages(fix.id, `<!-- factory:red-main-resolved:${a}`)).join("\n")).toContain(`the fix item ${fix.id} closed as already done`);
  });
});
