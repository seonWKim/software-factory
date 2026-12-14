import { describe, expect, it } from "vitest";
import { type CliAction, type LocalCliDeps, parseLocalCliArgs, runLocalCli } from "../src/core/local-cli.js";
import { dueWords } from "../src/core/tasks.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";

// Short task IDs (design 02-tasks): every task command takes a prefix of 8 or more characters, `tk_` optional, that
// matches one task; rows print the short ID first; the CLI makes the dashboard's ID format.

const USER = "local:dev@example.com" as UserId;
const A = "ca66dc89-1111-4111-8111-111111111111", B = "ca66dc89-2222-4222-8222-222222222222", C = "0b0b0b0b-3333-4333-8333-333333333333";

async function setup(ids: string[]) {
  const { store } = await newStore(new FakeClock("2026-12-07T12:00:00.000Z"));
  const queue = [...ids];
  const d: LocalCliDeps = {
    answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user: USER, from: "git user.email" },
    project: async () => PROJECT_KEY, read: async () => "", newId: () => queue.shift() ?? "unused",
  };
  /** As typed: `factory <command> <args...>`. */
  const run = (command: string, ...args: string[]) => {
    const a = parseLocalCliArgs(command, args);
    if ("error" in a) throw new Error(a.error);
    return runLocalCli(d, a as CliAction);
  };
  const cli = (...args: string[]) => run("task", ...args);
  const rows = () => store.db.all("SELECT * FROM controller_tasks ORDER BY id");
  return { store, run, cli, rows };
}

describe("task IDs the CLI makes", () => {
  it("are tk_ and 32 hex characters, the dashboard's format, and the row prints the 8-character short ID first", async () => {
    const { store, cli } = await setup([C]);
    const r = await cli("add", "Fix", "the", "roof", "2026-12-08", "09:00", "!1");
    expect((await store.listTasks(10)).map((t) => t.id)).toEqual(["tk_0b0b0b0b333343338333333333333333"]);
    expect(r.lines).toEqual(["0b0b0b0b\tFix the roof\tTue, Dec 8, 9:00 AM\t!1"]);
  });

  it("a due date with no time reads as the day alone", () => {
    expect(dueWords("2026-12-08", null)).toBe("Tue, Dec 8");
    expect(dueWords("2026-12-08", "21:05")).toBe("Tue, Dec 8, 9:05 PM");
  });
});

describe("a task named by a prefix", () => {
  it("every task command takes 8 or more characters, tk_ optional, and prints the full ID", async () => {
    const { store, run, cli } = await setup([A, C, "d0d0d0d0-4444-4444-8444-444444444444"]);
    await cli("add", "Fix", "the", "roof");
    await cli("add", "Call", "mum");
    const roof = "tk_ca66dc89111141118111111111111111", mum = "tk_0b0b0b0b333343338333333333333333";
    expect((await cli("sub", "ca66dc89", "Get", "three", "quotes")).lines).toEqual(["d0d0d0d0\tGet three quotes\tsub of ca66dc89"]);
    expect((await cli("edit", "tk_0b0b0b0b", "!2")).lines).toEqual(["edited 0b0b0b0b\tCall mum\t!2"]);
    expect(await run("project", "create", "Home")).toMatchObject({ code: 0 });
    expect((await cli("project", "0b0b0b0b3333", "+home")).lines).toEqual([`added ${mum} to +home`]);
    expect((await cli("show", "0b0b0b0b")).lines.slice(0, 2)).toEqual([mum, "0b0b0b0b\tCall mum\t!2"]);
    expect((await cli("done", "0b0b0b0b")).lines).toEqual([`done ${mum}`]);
    expect((await cli("reopen", "tk_0b0b0b0b")).lines).toEqual([`reopened ${mum}`]);
    expect((await cli("delete", "0b0b0b0b")).lines).toEqual([`deleted ${mum}`]);
    const built = await cli("build", "ca66dc89");
    expect(built.lines[0]).toMatch(new RegExp(`^built ${roof} as wi_`));
    expect((await store.getTask(roof))!.work_item_id).not.toBeNull();
  });

  it("a stored dashed ID still works whole and by prefix", async () => {
    const { store, cli } = await setup([]);
    await store.addTask({ id: `tk_${A}`, title: "Old", list: null, priority: null, due: null, due_time: null, recurrence: null, created_by: USER });
    expect((await cli("done", `tk_${A}`)).lines).toEqual([`done tk_${A}`]);
    expect((await cli("reopen", "ca66dc89-1111")).lines).toEqual([`reopened tk_${A}`]);
  });

  it("an ambiguous prefix is refused naming each match, an unknown one says No task, and neither writes", async () => {
    const { store, cli, rows } = await setup([]);
    for (const [id, title] of [[A, "Fix the roof"], [B, "Paint the door"]] as const) {
      await store.addTask({ id: `tk_${id}`, title, list: null, priority: null, due: null, due_time: null, recurrence: null, created_by: USER });
    }
    const before = await rows();
    expect(await cli("done", "ca66dc89")).toEqual({
      code: 1, lines: ["ca66dc89 names 2 tasks; give more of its ID:", `  ca66dc89\tFix the roof\ttk_${A}`, `  ca66dc89\tPaint the door\ttk_${B}`],
    });
    expect(await cli("sub", "ca66dc89", "Get", "three", "quotes")).toMatchObject({ code: 1 });
    expect(await cli("done", "ab12cd34")).toEqual({ code: 1, lines: ["No task ab12cd34"] });
    expect(await cli("done", "ca66dc8")).toEqual({ code: 1, lines: ["No task ca66dc8"] }); // under 8 characters
    expect(await rows()).toEqual(before);
    expect((await cli("done", "ca66dc89-2")).lines).toEqual([`done tk_${B}`]);
  });
});
