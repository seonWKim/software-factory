import { describe, expect, it } from "vitest";
import { AUTO_ACTOR } from "../src/core/policy.js";
import type { Timestamp, WorkItemId } from "../src/shared/types.js";
import type { Sandbox } from "../src/interfaces/sandbox.js";
import type { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { ME, UI_CHANGE, autoFactory, commitIn, git, stopped } from "./helpers/classifier.js";

/** The red main resolves itself once the checks pass again on a tip that descends from it (design 03-risk). */
describe("red main: main green again", { timeout: 60_000 }, () => {
  // The UI check fails on a tree holding BROKEN, except on the merge check's merged commit.
  const uiCheck = { command: ["sh", "-c", "git log -1 --format=%s | grep -q '(merge check)$' && exit 0; if git grep -q BROKEN; then echo 'FAIL  tests/broken.test.ts > is green'; exit 1; fi"], paths: ["web/"] };
  type F = Awaited<ReturnType<typeof autoFactory>>;
  const alerts = async (f: F, pattern: string) => (await f.store.listAlerts({ limit: 50 })).filter((a) => a.pattern === pattern);
  const open = async (f: F, pattern: string) => (await alerts(f, pattern)).filter((a) => a.dismissed_at === undefined || a.dismissed_at < a.created_at);

  /** Main turned red by a person's commit, then an automatic merge on it: red_main on tip A (the merge), auto stopped. */
  async function redOnA(controllerSandbox?: (s: NoOpSandbox) => Sandbox): Promise<{ f: F; a: string; second: WorkItemId }> {
    const f = await autoFactory({ spec: UI_CHANGE, ui_check: uiCheck, change: (n) => `changed ${n}\n`, ...(controllerSandbox && { controllerSandbox }) });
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

  /** The fix item the red main on `sha` filed. */
  async function fixOf(f: F, sha: string) {
    const action = (await f.store.db.all("SELECT delivered_ref FROM outbound_actions WHERE intent_key = ?", [`file_fix_item:red_main:${sha}`]))[0];
    return (await f.store.getWorkItemBySource("local", String(action!.delivered_ref)))!;
  }

  /** The fix item of the red main on `sha` closes as already done, its checks passing on the base (run-results). */
  async function closeAsDone(f: F, sha: string): Promise<WorkItemId> {
    const fix = await fixOf(f, sha);
    await f.store.transition({
      id: fix.id, expected_version: fix.version, patch: { stage: "CLOSED", close_reason: "completed", merge_sha: null, blocked_on: "none", blocked_reason: null },
      actor: { kind: "system", id: "system:controller" }, reason: "already_done", detail: { checks: "passed" },
    });
    return fix.id;
  }

  /** The mode rows auto mode wrote to set auto back on. */
  const restores = async (f: F) => (await f.modeRows()).filter((r) => r.new_value === '"auto"' && r.actor === AUTO_ACTOR);

  it("a passing check on tip B, which descends from red tip A, resolves the red_main alarm and auto mode goes back on", async () => {
    const { f, a, second } = await redOnA();
    const b = fixToB(f, a);
    await (await f.controller.unit("local-merge")).redMainCheck((await f.store.getWorkItem(second))!);
    expect(await open(f, "red_main")).toEqual([]);
    expect(await f.store.listAlertDismissals("2000-01-01T00:00:00.000Z" as Timestamp)).toContainEqual(expect.objectContaining({ pattern_key: `red_main:${a}`, dismissed_by: AUTO_ACTOR }));
    // The stop was the red main's: the mode is auto again, and its auto_stopped alarm is resolved.
    const rows = (await f.modeRows()).map((r) => [r.new_value, r.actor]);
    expect(rows[0]).toEqual(['"auto"', AUTO_ACTOR]);
    expect(rows[1]).toEqual(['"manual"', AUTO_ACTOR]);
    expect(await open(f, "auto_stopped")).toEqual([]);
    // The note names the passing check: its command and the tip it passed on, on the fix item's thread.
    const notes = (await f.messages((await fixOf(f, a)).id, `<!-- factory:red-main-resolved:${a}`)).join("\n");
    expect(notes).toContain(`\`sh -c exit 0\` passed in the red-main check after the merge of ${second} on \`${b.slice(0, 12)}\``);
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
    expect(await restores(f)).toEqual([]);
    expect((await open(f, "auto_stopped")).map((x) => x.error_code)).toEqual(["red_main"]);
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
    const fix = await closeAsDone(f, a);
    // The poll step (the role runs it each poll interval).
    await (await f.controller.unit("local-merge")).redMainFixedStep();
    expect(await open(f, "red_main")).toEqual([]);
    expect((await f.modeRows())[0]).toMatchObject({ new_value: '"auto"', actor: AUTO_ACTOR });
    expect(await open(f, "auto_stopped")).toEqual([]);
    expect((await f.messages(fix, `<!-- factory:red-main-resolved:${a}`)).join("\n")).toContain(`\`sh -c exit 0\` passed on \`main\` when the fix item ${fix} closed as already done`);
  });

  it("a red_main alarm raised days earlier resolves on a later passing check the same way", async () => {
    const { f, a, second } = await redOnA();
    f.clock.advance(3 * 86_400_000);
    fixToB(f, a);
    await (await f.controller.unit("local-merge")).redMainCheck((await f.store.getWorkItem(second))!);
    expect(await open(f, "red_main")).toEqual([]);
    expect((await f.modeRows())[0]).toMatchObject({ new_value: '"auto"', actor: AUTO_ACTOR });
    expect(await open(f, "auto_stopped")).toEqual([]);
  });

  it("several open red_main alarms resolve in one pass, and auto mode comes back once", async () => {
    const { f, a } = await redOnA();
    // A second red main, on the tip before A, with its own fix item.
    const before = git(f.repo, "rev-parse", `${a}^1`);
    await (await f.controller.unit("local-merge")).redMain(f.project.key, before, "red there too");
    await f.step();
    expect((await open(f, "red_main")).map((x) => x.pattern_key)).toEqual(expect.arrayContaining([`red_main:${a}`, `red_main:${before}`]));
    for (const sha of [a, before]) await closeAsDone(f, sha);
    await (await f.controller.unit("local-merge")).redMainFixedStep();
    expect(await open(f, "red_main")).toEqual([]);
    expect(await restores(f)).toHaveLength(1);
    expect(await open(f, "auto_stopped")).toEqual([]);
    // A second poll changes nothing.
    await (await f.controller.unit("local-merge")).redMainFixedStep();
    expect(await restores(f)).toHaveLength(1);
  });

  it("with no ancestry read on the controller's sandbox, the alarm stays open", async () => {
    const noAncestry = (s: NoOpSandbox): Sandbox => new Proxy(s, {
      get: (t, k) => (k === "exec"
        ? async (...x: Parameters<NoOpSandbox["exec"]>) => {
          if (x[1][1] === "merge-base") throw new Error("no ancestry read");
          return t.exec(...x);
        }
        : Reflect.get(t, k, t)),
    });
    const { f, a, second } = await redOnA(noAncestry);
    fixToB(f, a);
    await (await f.controller.unit("local-merge")).redMainCheck((await f.store.getWorkItem(second))!);
    expect((await open(f, "red_main")).map((x) => x.pattern_key)).toContain(`red_main:${a}`);
    expect(await restores(f)).toEqual([]);
  });
});
