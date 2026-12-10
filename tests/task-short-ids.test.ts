import { describe, expect, it } from "vitest";
import { type CliAction, type LocalCliDeps, parseLocalCliArgs, runLocalCli } from "../src/core/local-cli.js";
import { dueWords, shortTaskId } from "../src/core/tasks.js";
import type { NewTask } from "../src/shared/stores/tasks.js";
import type { UserId } from "../src/shared/types.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";
import { newStore } from "./helpers/store.js";

// Task short IDs (design 02-tasks): a prefix of 8 or more characters, `tk_` optional, names one task; one ID format.

const USER = "local:dev@example.com" as UserId;
const MOVERS = "tk_ca66dc89f9844fd4a98c4a68596e416b";
const RENT = "tk_ca66dc8aaaaa4ecf812a4a28f4fdbfb6";
const LEGACY = "tk_e758a1ba-1c0f-4ecf-812a-4a28f4fdbfb6";

async function setup() {
  const { store } = await newStore();
  let n = 0;
  const d: LocalCliDeps = {
    answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user: USER, from: "git user.email" }, project: async () => null, read: async () => "",
    newId: () => `0123456${++n}-aaaa-bbbb-cccc-ddddeeeeffff`,
  };
  const run = (word: string, ...args: string[]) => {
    const a = parseLocalCliArgs(word, args);
    if ("error" in a) throw new Error(a.error);
    return runLocalCli(d, a as CliAction);
  };
  const cli = (...args: string[]) => run("task", ...args);
  const add = (id: string, title: string, over: Partial<NewTask> = {}) =>
    store.addTask({ id, title, list: null, priority: null, due: null, due_time: null, recurrence: null, created_by: USER, ...over });
  return { store, cli, run, add };
}

describe("task prefixes", () => {
  it("done, reopen, edit, sub, build, show and delete take 8 characters, with or without tk_", async () => {
    const { store, cli, add } = await setup();
    await add(MOVERS, "Book movers");
    expect((await cli("done", "ca66dc89")).lines[0]).toBe(`done ${MOVERS}`);
    expect((await cli("reopen", "tk_ca66dc89")).lines[0]).toBe(`reopened ${MOVERS}`);
    expect((await cli("edit", "ca66dc89", "Book", "the", "movers")).lines[0]).toContain("Book the movers");
    const sub = await cli("sub", "ca66dc89", "Get three quotes");
    expect(sub.code).toBe(0);
    expect(sub.lines[0]!.startsWith("0123456")).toBe(true);
    expect(sub.lines[0]).toContain(`sub of ca66dc89`);
    expect((await cli("show", "ca66dc89")).lines[0]).toMatch(/^ca66dc89\tBook the movers\t/);
    expect((await cli("delete", "ca66dc89")).code).toBe(1); // has an open sub-task, named by its full ID
    expect((await store.listTasks(10)).length).toBe(2);
    expect((await cli("build", "ca66dc89")).code).toBe(1); // no repository project: refused, but the task was found
  });

  it("project add, remove and move take a prefix", async () => {
    const { cli, run, add } = await setup();
    await add(MOVERS, "Book movers");
    await run("project", "create", "Home");
    await run("project", "create", "Work");
    expect((await cli("project", "ca66dc89", "+home")).lines).toEqual([`added ${MOVERS} to +home`]);
    expect((await cli("project", "ca66dc89", "-home", "+work")).lines).toEqual([`moved ${MOVERS} from +home to +work`]);
    expect((await cli("project", "ca66dc89", "-work")).lines).toEqual([`took ${MOVERS} out of +work`]);
  });

  it("an older dashed ID still works whole, and by its prefix", async () => {
    const { cli, add } = await setup();
    await add(LEGACY, "Old one");
    expect((await cli("done", LEGACY)).lines[0]).toBe(`done ${LEGACY}`);
    expect((await cli("reopen", "e758a1ba-1c0f")).lines[0]).toBe(`reopened ${LEGACY}`);
  });

  it("an unknown or too short prefix says No task", async () => {
    const { cli, add } = await setup();
    await add(MOVERS, "Book movers");
    expect(await cli("sub", "ca66dc89x", "x")).toEqual({ code: 1, lines: ["No task ca66dc89x"] });
    expect(await cli("done", "bbbbbbbb")).toEqual({ code: 1, lines: ["No task bbbbbbbb"] });
    expect(await cli("done", "ca66dc8")).toEqual({ code: 1, lines: ["No task ca66dc8"] });
  });

  it("an ambiguous prefix names each task with its short ID and title, and changes nothing", async () => {
    const { store, cli, add } = await setup();
    await add(MOVERS, "Book movers");
    await add(RENT, "Pay rent");
    expect((await cli("done", "ca66dc8a")).lines[0]).toBe(`done ${RENT}`);
    await add("tk_ca66dc89f9844fd4a98c4a68596e0000", "Twin");
    expect(await cli("done", "ca66dc89")).toEqual({
      code: 1, lines: ["ca66dc89 names 2 tasks; give more of its ID:", "  ca66dc89  Twin", "  ca66dc89  Book movers"],
    });
    expect((await store.getTask(MOVERS))!.done_at).toBeNull();
  });
});

describe("task rows", () => {
  it("lead with the short ID, hold no - placeholders, say the due date in words and end with the full ID", async () => {
    const { cli } = await setup();
    const added = await cli("add", "Pay", "rent", "2026-12-08", "09:00", "!1", "#home");
    const id = added.lines[0]!.split("\t").at(-1)!;
    expect(id).toMatch(/^tk_[0-9a-f]{32}$/);
    expect(added.lines).toEqual([`${id.slice(3, 11)}\tPay rent\tTue, Dec 8, 9:00 AM\t!1\t#home\t${id}`]);
    const dateOnly = await cli("add", "Book", "movers", "2026-12-08");
    expect(dateOnly.lines[0]).toMatch(/^[0-9a-f]{8}\tBook movers\tTue, Dec 8\ttk_[0-9a-f]{32}$/);
    const sub = await cli("sub", id.slice(3, 11), "Get three quotes");
    expect(sub.lines[0]).toMatch(new RegExp(`^[0-9a-f]{8}\\tGet three quotes\\tsub of ${id.slice(3, 11)}\\ttk_[0-9a-f]{32}$`));
    const list = (await cli("list")).lines;
    expect(list.slice(3).every((l) => !l.includes("\t-") && /^[0-9a-f]{8}\t/.test(l))).toBe(true);
    expect(list).toHaveLength(3 + 3);
  });

  it("are made with the dashboard's ID format by the CLI", async () => {
    const { cli } = await setup();
    const row = (await cli("add", "One")).lines[0]!;
    expect(row.split("\t").at(-1)).toMatch(/^tk_[0-9a-f]{8}[0-9a-f]{24}$/);
  });
});

describe("dueWords and shortTaskId", () => {
  it("read as the dashboard does", () => {
    expect(dueWords("2026-12-08", "09:00")).toBe("Tue, Dec 8, 9:00 AM");
    expect(dueWords("2026-12-08", null)).toBe("Tue, Dec 8");
    expect(shortTaskId(MOVERS)).toBe("ca66dc89");
    expect(shortTaskId("tk_id1")).toBe("tk_id1");
  });
});
