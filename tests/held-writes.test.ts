// A held write that names no work item, confirmed by `confirm <id>` (design 08-permissions): confirmHeldWrite reads
// it by its own ID, checks the confirmer is the owner, and runs it through its declared capability (HELD_CAPABILITIES:
// the chat's `task add` as tasks.create, `plugins import` scanned again from its held selection words and stored
// through plugins.import) in process through the registry's callWrite. A refusal (not the owner, the capability, no mapped capability) stores it refused with one reply, the
// confirm row's refusal, and it never runs again.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { callWrite } from "../src/api/registry.js";
import { HELD_CAPABILITIES, selectionOfWords } from "../src/controller/units/commands/held-writes.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { GOAL_TOOL } from "../src/computer/computer-run.js";
import { type PluginSelectionInput, addTaskTool, callWriteTool, pluginsImportTool } from "../src/core/chat-agent-tools.js";
import { computerGoalTool } from "../src/core/chat-computer-goal.js";
import { chatPluginImport } from "../src/import/import-plugins.js";
import { type LocalCliDeps, runLocalCli } from "../src/core/local-cli.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { LLMProvider, LLMRequest } from "../src/shared/llm-provider.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";
import { FakeComputer } from "./helpers/fake-computer.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, issue, newStore, system } from "./helpers/store.js";

const OWNER = "local:owner@example.com" as UserId;
const HELPER = "local:helper@example.com" as UserId;
const WORDS = "call the bank tomorrow 09:00";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A HOME with one Claude Code skill, `review-helper`, which plugins.import scans. */
function home(): void {
  const h = realpathSync(mkdtempSync(join(tmpdir(), "sf-held-import-")));
  dirs.push(h);
  const skill = join(h, ".claude", "skills", "review-helper", "SKILL.md");
  mkdirSync(dirname(skill), { recursive: true });
  writeFileSync(skill, "# Review helper\n");
  vi.stubEnv("HOME", h);
}

/** The owner, permission_mode ask_all, and the controller; `confirm(id, user)` is `confirm <id>` then the command step. */
async function harness(extra: Partial<ConstructorParameters<typeof ControllerRole>[0]> = {}) {
  const clock = new FakeClock("2026-11-30T09:00:00.000Z");
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  await store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify("ask_all"), actor: OWNER });
  const controller = new ControllerRole({ store, source: new FakeSource(), auth: new OwnerAuth(store), clock, config, log: silent, scanner: cleanScanner, repeated_failure_rule: false, ...extra });
  let n = 0;
  const cli = (user: UserId): LocalCliDeps => ({ answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user, from: "git user.email" }, project: async () => PROJECT_KEY, read: async () => "", newId: () => `k${++n}` });
  const confirm = async (id: string, user: UserId = OWNER) => {
    const out = await runLocalCli(cli(user), { action: "confirm_held", held: id });
    await controller.tickCommands();
    return out;
  };
  const status = async (id: string) => (await store.getHeldWrite(id))?.status;
  /** The confirm rows' stored replies (their refusal), in order. */
  const replies = async () => (await storeSql(store).all("SELECT refusal FROM inbound_commands WHERE refusal IS NOT NULL ORDER BY seq")).map((r) => r.refusal as string);
  return { store, clock, confirm, status, replies, tick: () => controller.tickCommands() };
}

/** The chat's add_task in a turn under ask_all: held, its `confirm <id>`. */
async function heldAddTask(store: FactoryStore, turn = "turn00000001"): Promise<string> {
  const r = await addTaskTool({ store, scanner: cleanScanner }, turn).call({ words: WORDS });
  expect(r).toMatchObject({ ok: true, content: { outcome: "held" } });
  return (r as { content: { held_write: string } }).content.held_write;
}

/**
 * The chat's plugins_import in a turn under ask_all, through the chat's own tool and scan: held with its selection as
 * words, its `confirm <id>`. Held, it posts nothing.
 */
async function heldImport(store: FactoryStore, sel: PluginSelectionInput = {}, turn = "turn00000002"): Promise<string> {
  const plugins = chatPluginImport(async () => { throw new Error("a held import posts nothing"); });
  const r = await pluginsImportTool({ store, scanner: cleanScanner }, plugins, turn).call(sel);
  expect(r).toMatchObject({ ok: true, content: { outcome: "held" } });
  return (r as { content: { held_write: string } }).content.held_write;
}

describe("HELD_CAPABILITIES: the held commands confirm runs through a declared capability", () => {
  it("maps task add to tasks.create and plugins import to plugins.import, each a declared owner POST", () => {
    expect(HELD_CAPABILITIES["task add"]?.capability).toBe("tasks.create");
    expect(HELD_CAPABILITIES["plugins import"]?.capability).toBe("plugins.import");
    for (const m of Object.values(HELD_CAPABILITIES)) {
      expect(REGISTRY.capabilities.find((c) => c.id === m.capability)).toMatchObject({ method: "POST", permission: "owner" });
    }
  });

  it("reads the chat import's selection back from its held words: flags with their values, then items", () => {
    expect(selectionOfWords([])).toEqual({});
    expect(selectionOfWords(["--source", "claude", "--kind", "skill", "--from", "/a:b", "skill:claude:a", "mcp_server:codex:x:y"])).toEqual({
      sources: ["claude"], kinds: ["skill"], from: "/a:b",
      items: [{ kind: "skill", source: "claude", name: "a" }, { kind: "mcp_server", source: "codex", name: "x:y" }],
    });
  });
});

describe("callWrite: a POST capability in process", () => {
  it("answers 404 for an unknown id and 405 for a GET capability, running neither", async () => {
    const { store } = await newStore();
    const d = { store, scanner: cleanScanner, clock: new FakeClock() };
    expect(await callWrite(REGISTRY, d, "no.such", {}, OWNER)).toMatchObject({ status: 404 });
    expect(await callWrite(REGISTRY, d, "tasks.list", {}, OWNER)).toMatchObject({ status: 405 });
  });

  it("runs tasks.create as the actor, with the route's input check", async () => {
    const { store } = await newStore();
    const d = { store, scanner: cleanScanner, clock: new FakeClock() };
    expect(await callWrite(REGISTRY, d, "tasks.create", { id: "tk_cw_00000001" }, OWNER)).toMatchObject({ status: 400 });
    expect(await callWrite(REGISTRY, d, "tasks.create", { id: "tk_cw_00000001", words: "water the plants" }, OWNER)).toMatchObject({ status: 200 });
    expect((await store.listTasks(100)).map((t) => [t.id, t.title, t.created_by])).toEqual([["tk_cw_00000001", "water the plants", OWNER]]);
  });
});

describe("confirm <id> runs a held chat write through its capability", () => {
  it("a chat add_task held under ask_all, confirmed by the owner, adds the task once and stores the held write confirmed", async () => {
    const h = await harness();
    const id = await heldAddTask(h.store);
    expect(await h.store.listTasks(100)).toEqual([]);
    await h.confirm(id);
    expect((await h.store.listTasks(100)).map((t) => [t.id, t.title, t.created_by])).toEqual([["tk_turn00000001", "call the bank", OWNER]]);
    expect(await h.status(id)).toBe("confirmed");
    expect(await h.replies()).toEqual([]);
    // A row stored anyway (a race with the CLI's own check) applies nothing and says so; still one task.
    await h.store.appendCliCommand({ key: "cli:race", actor: OWNER, command: "held_write_confirm", args: { held: id } });
    await h.confirm(id);
    expect((await h.store.listTasks(100)).map((t) => t.id)).toEqual(["tk_turn00000001"]);
    expect(await h.replies()).toEqual([expect.stringMatching(/^Nothing was applied this time: `task add call the bank tomorrow 09:00` \(hw_[0-9a-f]{32}\) was already confirmed\.$/)]);
  });

  const selections: [string, PluginSelectionInput][] = [
    ["no selection", {}], ["a sources-only selection", { sources: ["claude"] }], ["named items", { items: [{ kind: "skill", source: "claude", name: "review-helper" }] }],
  ];
  for (const [what, sel] of selections) {
    it(`a chat plugins_import held with ${what}, confirmed by the owner, scans again, runs the import and stores the held write confirmed`, async () => {
      home();
      const h = await harness();
      const id = await heldImport(h.store, sel);
      expect(await storeSql(h.store).all("SELECT * FROM ext_skill_refs")).toEqual([]);
      await h.confirm(id);
      expect(await storeSql(h.store).all("SELECT source, name, added_by FROM ext_skill_refs")).toEqual([{ source: "claude", name: "review-helper", added_by: OWNER }]);
      expect(await h.status(id)).toBe("confirmed");
      expect(await h.replies()).toEqual([]);
    });
  }

  it("a chat plugins_import whose items are gone by the confirm is stored refused with one reply, importing nothing", async () => {
    home();
    const h = await harness();
    const id = await heldImport(h.store, { sources: ["claude"] });
    vi.stubEnv("HOME", realpathSync(mkdtempSync(join(tmpdir(), "sf-held-empty-"))));
    await h.confirm(id);
    expect(await storeSql(h.store).all("SELECT * FROM ext_skill_refs")).toEqual([]);
    expect(await h.status(id)).toBe("refused");
    expect(await h.replies()).toEqual([`\`plugins import --source claude\` (${id}) was not applied: nothing found to import.`]);
  });

  it("a confirm by someone who is not the owner runs nothing: no task, no import; each is stored refused with one reply", async () => {
    home();
    const h = await harness();
    const task = await heldAddTask(h.store), imp = await heldImport(h.store, { items: [{ kind: "skill", source: "claude", name: "review-helper" }] });
    await h.confirm(task, HELPER);
    await h.confirm(imp, HELPER);
    expect(await h.store.listTasks(100)).toEqual([]);
    expect(await storeSql(h.store).all("SELECT * FROM ext_skill_refs")).toEqual([]);
    expect([await h.status(task), await h.status(imp)]).toEqual(["refused", "refused"]);
    const replies = await h.replies();
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatch(new RegExp(`^\`task add ${WORDS}\` \\(${task}\\) was not applied: only the owner may send this command\\.$`));
    expect(replies[1]).toMatch(new RegExp(`^\`plugins import skill:claude:review-helper\` \\(${imp}\\) was not applied: only the owner may send this command\\.$`));
    // Refused, it never runs again, not even for the owner.
    expect((await h.confirm(task)).lines[0]).toContain("was already refused");
    expect(await h.store.listTasks(100)).toEqual([]);
  });

  it("a held write the capability refuses is stored refused with one reply saying why, and is never applied again", async () => {
    const h = await harness();
    const { write } = await h.store.holdWrite({ key: "tk_bad00000001", command: "task add", args: [""], actor: "service:chat" as UserId, mode: "ask_all" });
    await h.confirm(write.id);
    expect(await h.store.listTasks(100)).toEqual([]);
    expect(await h.status(write.id)).toBe("refused");
    const replies = await h.replies();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(new RegExp(`^\`task add \` \\(${write.id}\\) was not applied: tasks\\.create refused it \\(400\\): `));
    expect((await h.confirm(write.id)).lines[0]).toContain("was already refused");
    expect(await h.replies()).toHaveLength(1);
  });

  it("a held write that names no stored item and no mapped capability is refused with one reply, running nothing", async () => {
    const h = await harness();
    const { write } = await h.store.holdWrite({ key: "coordinator:done:tk_1", command: "task done", args: ["tk_1"], actor: "service:coordinator" as UserId, mode: "ask_all" });
    await h.confirm(write.id);
    expect(await h.status(write.id)).toBe("refused");
    expect(await h.replies()).toEqual([`\`task done tk_1\` (${write.id}) was not applied: it names no stored work item and no capability a confirm can run.`]);
  });

  it("a chat call_write held under ask_all, confirmed by the owner, runs its capability once as the owner; a second confirm changes nothing", async () => {
    const h = await harness();
    const caller = {
      owner: OWNER,
      declared: (id: string) => (REGISTRY.capabilities.some((c) => c.id === id && c.method === "POST") ? { reversible: false } : null),
      call: async () => { throw new Error("a held call_write runs nothing in the turn"); },
    };
    const r = await callWriteTool({ store: h.store, scanner: cleanScanner, now: () => h.clock.now() }, caller, "turn00000005").call({ id: "projects.create", input: { id: "pj_cw000001", name: "Garden" } });
    const id = (r as { content: { held_write: string } }).content.held_write;
    expect(await h.store.getProjectBySlug("garden")).toBeNull();
    await h.confirm(id);
    expect(await h.status(id)).toBe("confirmed");
    expect(await h.replies()).toEqual([]);
    expect(await h.store.getProjectBySlug("garden")).toMatchObject({ id: "pj_cw000001", name: "Garden", created_by: OWNER });
    expect((await h.confirm(id)).lines[0]).toContain("was already confirmed");
    expect(await h.replies()).toEqual([]);
  });

  it("a held call_write of contexts.set, confirmed by the owner, stores the folder once as the owner; a second confirm changes nothing", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sf-held-ctx-")));
    dirs.push(root);
    mkdirSync(join(root, "notes"));
    const check = { home: join(root, "home"), expand: (p: string) => p, real: (p: string) => { try { return realpathSync(p); } catch { return null; } }, repo: join(root, "repo"), state: join(root, "state"), deny_paths: [] };
    const contexts = { entries: [], reader: { list: async () => [], read: async () => "", realpath: async (p: string) => p }, check };
    const h = await harness({ contexts });
    const input = JSON.stringify({ contexts: [{ name: "notes", path: join(root, "notes") }] });
    const { write } = await h.store.holdWrite({ key: "cw_ctx_1", command: "call write", args: ["contexts.set", input], actor: OWNER, mode: "ask_all" });
    await h.confirm(write.id);
    expect(await h.status(write.id)).toBe("confirmed");
    expect(await h.replies()).toEqual([]);
    const stored = async () => (await h.store.listSettingOverrides()).filter((o) => o.key === "contexts").map((o) => ({ value: JSON.parse(o.value), set_by: o.set_by }));
    expect(await stored()).toEqual([{ value: [{ name: "notes", path: join(root, "notes"), enabled: true }], set_by: OWNER }]);
    expect((await h.confirm(write.id)).lines[0]).toContain("was already confirmed");
    expect(await h.replies()).toEqual([]);
    expect(await stored()).toHaveLength(1);
  });

  it("a chat call_write of items.command held in full mode, confirmed by the owner, sends the item command once as the owner; a second confirm changes nothing", async () => {
    const h = await harness();
    await h.store.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify("full"), actor: OWNER });
    const { item } = await h.store.createWorkItem(issue(1), system);
    const caller = {
      owner: OWNER,
      declared: (id: string) => (REGISTRY.capabilities.some((c) => c.id === id && c.method === "POST") ? { reversible: false } : null),
      call: async () => { throw new Error("a held call_write runs nothing in the turn"); },
    };
    const r = await callWriteTool({ store: h.store, scanner: cleanScanner, now: () => h.clock.now() }, caller, "turn00000006").call({ id: "items.command", input: { id: item.id, command: "retry" } });
    expect(r).toMatchObject({ ok: true, content: { outcome: "held", mode: "full" } });
    const id = (r as { content: { held_write: string } }).content.held_write;
    const sent = async () => (await h.store.listAppCommandRequestsForItem(item.id, 10)).map((q) => [q.command, q.actor]);
    expect(await sent()).toEqual([]);
    await h.confirm(id);
    expect(await h.replies()).toEqual([]);
    expect(await h.status(id)).toBe("confirmed");
    expect(await sent()).toEqual([["retry", OWNER]]);
    expect((await h.confirm(id)).lines[0]).toContain("was already confirmed");
    expect(await sent()).toEqual([["retry", OWNER]]);
  });

  it("callWrite without the caller's owner decision refuses an owner check (no forced allow)", async () => {
    const h = await harness();
    const contexts = { entries: [], reader: { list: async () => [], read: async () => "", realpath: async (p: string) => p }, check: { home: "/h", expand: (p: string) => p, real: () => null, repo: "/r", state: "/s", deny_paths: [] } };
    const r = await callWrite(REGISTRY, { store: h.store, scanner: cleanScanner, clock: h.clock, settings: { contexts }, pauses: undefined } as never, "contexts.set", { contexts: [] }, OWNER);
    expect(r.status).toBe(403);
  });

  it("a held call_write of a deny-listed capability, or with an input that is no object, is refused on confirm and runs nothing", async () => {
    const h = await harness();
    const denied = (await h.store.holdWrite({ key: "cw_x_1", command: "call write", args: ["settings.write", "{}"], actor: OWNER, mode: "ask_all" })).write;
    const bad = (await h.store.holdWrite({ key: "cw_x_2", command: "call write", args: ["projects.create", "[1]"], actor: OWNER, mode: "ask_all" })).write;
    await h.confirm(denied.id);
    await h.confirm(bad.id);
    expect([await h.status(denied.id), await h.status(bad.id)]).toEqual(["refused", "refused"]);
    expect(await h.replies()).toEqual([
      `\`call write settings.write {}\` (${denied.id}) was not applied: the chat may never run settings.write.`,
      `\`call write projects.create [1]\` (${bad.id}) was not applied: its input is not a JSON object.`,
    ]);
  });

  it("a chat computer_goal, confirmed by the owner, runs its goal once through computer.goal and stores its end", async () => {
    const seen: LLMRequest[] = [];
    const llm: LLMProvider = {
      async complete(req) {
        seen.push(req);
        return { text: "", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null }, tool_calls: [{ id: "c1", name: GOAL_TOOL, arguments: JSON.stringify({ kind: "done" }) }] };
      },
    };
    const computer = new FakeComputer();
    const h = await harness({ llm, computer: { computer, banks: [] } });
    const r = await computerGoalTool({ store: h.store, scanner: cleanScanner }, "turn00000003").call({ goal: "open Notes", steps: 3 });
    const id = (r as { content: { held_write: string } }).content.held_write;
    expect([HELD_CAPABILITIES["computer run"]?.capability, await h.status(id), computer.calls, seen]).toEqual(["computer.goal", "pending", [], []]);
    await h.confirm(id);
    expect(await h.status(id)).toBe("confirmed");
    expect(await h.replies()).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(await h.store.getComputerGoal(`cg_${id}`)).toMatchObject({ status: "done" });
    expect((await h.store.listActivity({ kind: "computer_goal" })).map((a) => [a.subject, a.outcome, a.actor_id])).toEqual([[`cg_${id}`, "done", OWNER]]);
    // A second confirm runs nothing more.
    expect((await h.confirm(id)).lines[0]).toContain("was already confirmed");
    expect(seen).toHaveLength(1);
  });

  it("a confirmed computer run with plugins.computer left out is refused with one reply, running nothing", async () => {
    const h = await harness();
    const r = await computerGoalTool({ store: h.store, scanner: cleanScanner }, "turn00000004").call({ goal: "open Notes" });
    const id = (r as { content: { held_write: string } }).content.held_write;
    await h.confirm(id);
    expect(await h.status(id)).toBe("refused");
    expect(await h.replies()).toEqual([expect.stringMatching(/computer\.goal refused it \(404\).*plugins\.computer/)]);
    expect(await h.store.getComputerGoal(`cg_${id}`)).toBeNull();
  });
});

// The Chat page's Cancel and Confirm under a reply (design 09-dashboard-chat): chat.held answers a held write by its id
// as the page's acting user. Confirm stores the same confirm row as `factory confirm <id>`; Cancel marks it refused.
describe("chat.held: the chat page's Confirm and Cancel of a held write", () => {
  const goalModel = (seen: LLMRequest[]): LLMProvider => ({
    async complete(req) {
      seen.push(req);
      return { text: "", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null }, tool_calls: [{ id: "c1", name: GOAL_TOOL, arguments: JSON.stringify({ kind: "done" }) }] };
    },
  });
  const heldGoal = async (store: FactoryStore, turn: string) =>
    ((await computerGoalTool({ store, scanner: cleanScanner }, turn).call({ goal: "open Chrome and load the extension" })) as { content: { held_write: string } }).content.held_write;
  const answer = (h: { store: FactoryStore; clock: FakeClock }, id: string, a: "confirm" | "cancel") =>
    callWrite(REGISTRY, { store: h.store, scanner: cleanScanner, clock: h.clock } as never, "chat.held", { id, answer: a }, OWNER);

  it("Confirm stores the owner's confirm: the controller then runs the desktop goal once; a second answer is 409", async () => {
    const seen: LLMRequest[] = [];
    const computer = new FakeComputer();
    const h = await harness({ llm: goalModel(seen), computer: { computer, banks: [] } });
    const id = await heldGoal(h.store, "turn00000005");
    expect(await answer(h, id, "confirm")).toMatchObject({ status: 200, value: { state: "confirmed" } });
    expect(seen).toEqual([]);
    await h.tick();
    expect(await h.status(id)).toBe("confirmed");
    expect(seen).toHaveLength(1);
    expect(await h.store.getComputerGoal(`cg_${id}`)).toMatchObject({ status: "done" });
    expect(await answer(h, id, "confirm")).toMatchObject({ status: 409 });
    expect(await answer(h, id, "cancel")).toMatchObject({ status: 409 });
  });

  it("Cancel marks it refused and nothing runs, also after the controller's next step; a later Confirm is 409", async () => {
    const seen: LLMRequest[] = [];
    const computer = new FakeComputer();
    const h = await harness({ llm: goalModel(seen), computer: { computer, banks: [] } });
    const id = await heldGoal(h.store, "turn00000006");
    expect(await answer(h, id, "cancel")).toMatchObject({ status: 200, value: { state: "cancelled" } });
    await h.tick();
    expect(await h.status(id)).toBe("refused");
    expect([seen, computer.calls, await h.store.getComputerGoal(`cg_${id}`)]).toEqual([[], [], null]);
    expect(await answer(h, id, "confirm")).toMatchObject({ status: 409 });
    await h.tick();
    expect(seen).toEqual([]);
  });

  it("answers 404 for a held write that is not stored", async () => {
    const h = await harness();
    expect(await answer(h, "hw_00000000000000000000000000000000", "confirm")).toMatchObject({ status: 404 });
  });
});
