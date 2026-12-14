import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DECLARATIONS } from "../src/api/index.js";
import { CHAT } from "../src/api/capabilities/chat.js";
import { Router, type ControllerUnits } from "../src/controller/index.js";
import { Kernel } from "../src/controller/units/kernel.js";
import autoWindowUnit from "../src/controller/units/auto-window/auto-window.unit.js";
import { CHAT_DENIED, CHAT_WRITES, CHAT_WRITE_DENIED, OwnerAuth, permissionGate, readPermissionMode } from "../src/core/authorize.js";
import { KEEP_GOING_MAX_HOURS, chatWritesInWindow, endKeepGoing, keepGoingCardOf, startAnswer } from "../src/core/chat-keep-going.js";
import type { ControllerDeps } from "../src/core/controller-deps.js";
import { type LocalCliDeps, runLocalCli } from "../src/core/local-cli.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";
import type { LLMProvider, LLMRequest } from "../src/shared/llm-provider.js";
import { FACTORY_THREAD } from "../src/shared/stores/chat.js";
import { PERMISSION_MODES } from "../src/shared/stores/permission-mode.js";
import { tickAt } from "../src/shared/ticks/tick-generator.js";
import type { UserId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";

// The Keep going window from the chat (design 04-chat-agent, 08-permissions): chat.keep-going.start is held for the
// owner's Start in every mode, capped at 4 hours, extends a running window under its id; chat.keep-going.end is the
// owner's click only; the auto-window unit posts the one report; and only the listed files read the window's setting.

// The card's lines, from the page's own module (a .tsx file, so loaded by its path).
const PAGE = "../web/src/views/chat-keep-going.js";
type Info = { window: { id: string; ends_at: string } | null; without_asking: string[]; chat_runs: string[]; chat_asks: string[]; max_hours: number };
const { keepGoingLines } = (await import(/* @vite-ignore */ PAGE)) as { keepGoingLines: (hours: number | null, info: Info, now: number) => string[] };

const OWNER = "local:owner" as UserId;
const START = "2026-12-14T09:00:00.000Z";
const HOUR = 60 * 60_000;
const USAGE = { input_tokens: 1, output_tokens: 1, cost_usd: null };
const KEY = "permission_window";

async function pageDeps(store: FactoryStore, clock: FakeClock, llm?: LLMProvider) {
  const pauses: UiPauses = { principal: async () => OWNER, authorize: async () => ({ allow: true }), csrfToken: newCsrfToken(), log: silent };
  const d = {
    store, scanner: cleanScanner, clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses,
    settings: { ask: { llm, log: silent }, base: { file: {}, layers: { defaults: {}, projects: {} } }, resolveProject: async () => null } as unknown as UiSettings,
    commands: { actor: OWNER, source: "config", token: "" },
  } as unknown as PauseDeps;
  const call = async (method: "GET" | "POST", url: string, body?: unknown) => {
    const r = await respond(d, { method, url, host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: r.status, value: JSON.parse(String(r.body)) as Record<string, unknown> };
  };
  return call;
}

const windows = async (store: FactoryStore) => (await store.listSettingOverrides()).filter((o) => o.key === KEY).map((o) => ({ value: JSON.parse(o.value) as { id: string; mode: string; ends_at: string }, set_by: o.set_by }));

/** One chat turn whose model calls call_write once per (id, input): the chat.send answer, what the model read back, and the writes held. */
async function turn(calls: readonly [string, Record<string, unknown>][], settings: Record<string, unknown>) {
  const clock = new FakeClock(START);
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  for (const [key, value] of Object.entries(settings)) await store.setSettingOverride({ key, project: "", value: JSON.stringify(value), actor: OWNER });
  const seen: LLMRequest[] = [];
  const llm: LLMProvider = {
    complete: async (req) => (seen.push(req), seen.length > 1 ? { stop_reason: "end", text: "Done.", usage: USAGE } : {
      stop_reason: "end", text: "", usage: USAGE, tool_calls: calls.map(([id, input], n) => ({ id: `c_${n}`, name: "call_write", arguments: JSON.stringify({ id, input }) })),
    }),
  };
  const call = await pageDeps(store, clock, llm);
  const sent = await call("POST", "/api/v1/chat/send", { text: "keep going for two hours" });
  expect(sent.value).toMatchObject({ outcome: "answered" });
  return { store, sent: sent.value, second: JSON.stringify(seen[1]), held: (await store.listHeldWrites(50)).map((h) => [h.args[0], h.mode]) };
}

const RUNNING = { id: "win_1", mode: "full", ends_at: "2026-12-14T10:00:00.000Z" };

describe("a chat turn and chat.keep-going.start", () => {
  it.each([
    ...PERMISSION_MODES.map((mode) => ({ name: mode as string, mode, settings: { permission_mode: mode } as Record<string, unknown> })),
    { name: "a running window", mode: "full", settings: { permission_mode: "ask_all", [KEY]: RUNNING } },
  ])("is held in $name and starts no window until the owner confirms", async ({ mode, settings }) => {
    const before = settings[KEY] ?? null;
    const { store, sent, held } = await turn([["chat.keep-going.start", { hours: 2 }]], settings);
    expect(held).toEqual([["chat.keep-going.start", mode]]);
    expect((await windows(store)).map((w) => w.value)).toEqual(before === null ? [] : [before]);
    // The card the page draws: the held write, with the hours it asks for.
    expect(sent.held).toEqual([expect.objectContaining({ tool: "call_write", keep_going: { hours: 2 } })]);
  });

  it("is not on CHAT_DENIED and is held by the gate in every mode; settings.write stays refused in every mode", () => {
    expect(CHAT_DENIED).toContain("settings.write");
    expect(CHAT_DENIED).not.toContain("chat.keep-going.start");
    const gate = (mode: (typeof PERMISSION_MODES)[number], capability: string) => {
      const c = DECLARATIONS.find((x) => x.id === capability)!;
      return permissionGate({ mode, reversible: c.reversible, origin: "agent", in_chat_turn: true, command: "call write", chat_tool: "call_write", capability, ...(c.without_asking !== undefined && { without_asking: c.without_asking }) });
    };
    for (const mode of PERMISSION_MODES) {
      expect(gate(mode, "chat.keep-going.start")).toEqual({ outcome: "hold" });
      expect(gate(mode, "settings.write")).toEqual({ outcome: "refuse", reason: CHAT_WRITE_DENIED });
    }
  });

  it("never runs End now or a settings write from a chat turn, in full or in a window", async () => {
    for (const settings of [{ permission_mode: "full" }, { permission_mode: "full", [KEY]: RUNNING }]) {
      const { store, second, held } = await turn([["chat.keep-going.end", {}], ["settings.write", { key: KEY, value: null }]], settings);
      expect(second).toContain("No POST feature chat.keep-going.end.");
      expect(second).toContain("the chat may never run settings.write");
      expect(held).toEqual([]);
      expect((await windows(store)).map((w) => w.value)).toEqual(KEY in settings ? [RUNNING] : []);
    }
  });
});

describe("the length cap", () => {
  it.each([5, 4.5, 0, -1, "2"])("refuses a start of %s hours with 400 and writes nothing", async (hours) => {
    const clock = new FakeClock(START);
    const { store } = await newStore(clock);
    await store.claimOwner(OWNER);
    const call = await pageDeps(store, clock);
    expect((await call("POST", "/api/v1/chat/keep-going/start", { hours })).status).toBe(400);
    expect(await windows(store)).toEqual([]);
  });

  it("gives a card over the cap no hours, so it shows no end and no Start; a card within it ends at most 4 hours from now", () => {
    expect(keepGoingCardOf(["chat.keep-going.start", JSON.stringify({ hours: 6 })])).toEqual({ hours: null });
    expect(keepGoingCardOf(["chat.keep-going.start", "{}"])).toEqual({ hours: 1 });
    expect(keepGoingCardOf(["contexts.set", "{}"])).toBeUndefined();
    const info = { window: null, without_asking: ["tasks"], chat_runs: [], chat_asks: [], max_hours: KEEP_GOING_MAX_HOURS };
    const now = Date.parse(START);
    const over = keepGoingLines(null, info, now);
    expect(over).toEqual([expect.stringContaining("at most 4 hours")]);
    expect(keepGoingLines(9, info, now)).toEqual(over);
    const at4 = keepGoingLines(4, info, now).join("\n");
    const end = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(now + 4 * HOUR));
    expect(at4).toContain(`Ends at ${end}`);
  });
});

/** The owner, the controller, and `confirm(id)`: `confirm <id>` then the command step, as the card's Start stores it. */
async function controller() {
  const clock = new FakeClock(START);
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  const role = new ControllerRole({ store, source: new FakeSource(), auth: new OwnerAuth(store), clock, config, log: silent, scanner: cleanScanner, repeated_failure_rule: false });
  let n = 0;
  const cli: LocalCliDeps = { answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user: OWNER, from: "git user.email" }, project: async () => PROJECT_KEY, read: async () => "", newId: () => `k${++n}` };
  let keys = 0;
  const hold = async (input: Record<string, unknown>) =>
    (await store.holdWrite({ key: `cw_ct_${++keys}_1`, command: "call write", args: ["chat.keep-going.start", JSON.stringify(input)], actor: OWNER, mode: "full" })).write.id;
  const confirm = async (id: string) => {
    await runLocalCli(cli, { action: "confirm_held", held: id });
    await role.tickCommands();
    return (await store.getHeldWrite(id))?.status;
  };
  return { store, clock, hold, confirm };
}

describe("confirming Start, and Extend", () => {
  it("stores one window in mode full that ends at the confirm time plus the hours, as the owner", async () => {
    const h = await controller();
    const id = await h.hold({ hours: 3 });
    h.clock.advance(10 * 60_000);
    expect(await h.confirm(id)).toBe("confirmed");
    const stored = await windows(h.store);
    expect(stored).toEqual([{ value: { id: expect.stringMatching(/^win_/), mode: "full", ends_at: new Date(Date.parse(START) + 10 * 60_000 + 3 * HOUR).toISOString() }, set_by: OWNER }]);
    expect(await readPermissionMode(h.store, h.clock.now())).toBe("full");
    expect(await readPermissionMode(h.store)).toBe("ask_irreversible");
  });

  it("asks for 1 hour when the start names none", async () => {
    const h = await controller();
    expect(await h.confirm(await h.hold({}))).toBe("confirmed");
    expect((await windows(h.store)).map((w) => w.value.ends_at)).toEqual([new Date(Date.parse(START) + HOUR).toISOString()]);
  });

  it("extends a running window under its id, its end now plus up to 4 hours", async () => {
    const h = await controller();
    await h.confirm(await h.hold({ hours: 1 }));
    const [first] = await windows(h.store);
    h.clock.advance(30 * 60_000);
    // The second card offers Extend: the page reads the running window.
    const call = await pageDeps(h.store, h.clock);
    expect((await call("GET", "/api/v1/chat/keep-going")).value.window).toEqual({ id: first!.value.id, ends_at: first!.value.ends_at });
    expect(await h.confirm(await h.hold({ hours: 4 }))).toBe("confirmed");
    expect((await windows(h.store)).map((w) => w.value)).toEqual([{ id: first!.value.id, mode: "full", ends_at: new Date(h.clock.now().getTime() + 4 * HOUR).toISOString() }]);
  });

  it("refuses a confirmed start over the cap and leaves the running window as it was", async () => {
    const h = await controller();
    await h.confirm(await h.hold({ hours: 2 }));
    const before = await windows(h.store);
    expect(await h.confirm(await h.hold({ hours: 8 }))).toBe("refused");
    expect(await windows(h.store)).toEqual(before);
  });
});

describe("the card's words", () => {
  it("names what runs without asking from the features marked without_asking, what still asks, and the end", async () => {
    const clock = new FakeClock(START);
    const { store } = await newStore(clock);
    const read = (await (await pageDeps(store, clock))("GET", "/api/v1/chat/keep-going")).value as Info;
    const areas = [...new Set(DECLARATIONS.filter((c) => c.method === "POST" && c.without_asking === true).map((c) => c.area))];
    const own = chatWritesInWindow();
    expect(read).toEqual({ window: null, without_asking: areas, chat_runs: own.runs, chat_asks: own.asks, max_hours: 4 });
    expect(areas).toEqual(expect.arrayContaining(["tasks", "calendar"]));
    const lines = keepGoingLines(2, read, Date.parse(START));
    for (const area of areas) expect(lines[1]).toContain(area);
    for (const words of ["adding a to-do", "answering a suggestion", "remembering a rule", "changing the appearance"]) expect(lines[1]).toContain(words);
    expect(lines[2]).toMatch(/^Still asks: approve, merge, retry, removing a chat, /);
    for (const words of ["desktop runs", "building a change", "importing plugins"]) {
      expect(lines[2]).toContain(words);
      expect(lines[1]).not.toContain(words);
    }
    expect(lines.at(-1)).toMatch(/^Ends at /);
  });

  it("in a window (mode full) each of the chat's own writes runs or is held as the card says", () => {
    const { runs, asks } = chatWritesInWindow();
    const lines = keepGoingLines(1, { window: null, without_asking: [], chat_runs: runs, chat_asks: asks, max_hours: 4 }, Date.parse(START));
    expect(runs).toEqual(expect.arrayContaining(["add_task", "suggestion_answer", "remember_rule", "appearance_set"]));
    expect(asks).toEqual(expect.arrayContaining(["build_change", "plugins_import", "computer_goal"]));
    for (const w of CHAT_WRITES.filter((x) => x.tool !== "call_write")) {
      const outcome = permissionGate({ mode: "full", reversible: undefined, origin: "agent", in_chat_turn: true, command: w.command, chat_tool: w.tool }).outcome;
      expect([w.tool, outcome]).toEqual([w.tool, asks.includes(w.tool) ? "hold" : "run"]);
      expect(runs.includes(w.tool) !== asks.includes(w.tool), w.tool).toBe(true);
    }
    // Each tool has its own words on the card: a new chat write without them shows as "another chat action".
    expect(lines.join("\n")).not.toContain("another chat action");
  });
});

describe("End now", () => {
  it("sets the end to now at once, holds nothing, and the stored mode applies again", async () => {
    const clock = new FakeClock(START);
    const { store } = await newStore(clock);
    await store.claimOwner(OWNER);
    const call = await pageDeps(store, clock);
    expect((await call("POST", "/api/v1/chat/keep-going/start", { hours: 2 })).status).toBe(200);
    clock.advance(5 * 60_000);
    expect(await call("POST", "/api/v1/chat/keep-going/end", {})).toEqual({ status: 200, value: { ended: true } });
    expect((await windows(store)).map((w) => w.value.ends_at)).toEqual([clock.now().toISOString()]);
    expect(await store.listHeldWrites(10)).toEqual([]);
    expect(await readPermissionMode(store, clock.now())).toBe("ask_irreversible");
    expect((await call("GET", "/api/v1/chat/keep-going")).value.window).toBeNull();
    expect((await call("POST", "/api/v1/chat/keep-going/end", {})).value).toEqual({ ended: false });
  });

  it("is declared, so the chat page's click needs no hand-written route", () => {
    expect(DECLARATIONS.find((c) => c.id === "chat.keep-going.end")).toMatchObject({ method: "POST", permission: "owner" });
  });
});

/** A store, the page's calls, the auto-window unit's poll and the Factory thread's reports. */
async function ending() {
  const clock = new FakeClock(START);
  const { store } = await newStore(clock);
  const none = async () => { throw new Error("no message is written"); };
  const deps = { store, clock, config, scanner: cleanScanner, log: silent, auth: {}, settings: { values: () => ({}) }, sources: [] } as unknown as ControllerDeps;
  const k = new Kernel(deps, { record: none, announce: none, emit: none, actions: none, byKey: none }, { beforeMerge: none });
  const router = new Router([autoWindowUnit] as unknown as ControllerUnits, k, {
    kinds: [], messages: [], guard: async (_w, fn) => fn(), reader: k.reader, commit: (d) => k.commit(d), now: () => tickAt("event", 1, clock.now().getTime()),
  });
  const poll = () => router.step("auto window", tickAt("poll", 1, clock.now().getTime()));
  const reports = async () => (await store.listChatMessages(FACTORY_THREAD)).map((m) => m.content);
  return { clock, store, k, poll, reports, call: await pageDeps(store, clock) };
}

describe("the window's end", () => {
  it("posts the one existing report once and clears the window", async () => {
    const { clock, store, poll, call } = await ending();
    await call("POST", "/api/v1/chat/keep-going/start", { hours: 1 });
    const [w] = await windows(store);
    await poll();
    expect(await store.listChatMessages(FACTORY_THREAD)).toEqual([]);
    clock.advance(1_000);
    expect(await endKeepGoing(store, { actor: OWNER, now: clock.now() })).not.toBeNull();
    clock.advance(1_000);
    await poll();
    await poll();
    const reports = (await store.listChatMessages(FACTORY_THREAD)).map((m) => m.content);
    expect(reports).toEqual([expect.stringContaining(`[window ${w!.value.id}]`)]);
    expect(await windows(store)).toEqual([]);
  });

  it("after End now, a Start before the next tick keeps the ended window's id, so one report covers both parts", async () => {
    const { clock, store, poll, reports, call } = await ending();
    await call("POST", "/api/v1/chat/keep-going/start", { hours: 1 });
    const [w] = await windows(store);
    clock.advance(1_000);
    await call("POST", "/api/v1/chat/keep-going/end", {});
    expect((await call("POST", "/api/v1/chat/keep-going/start", { hours: 2 })).value).toMatchObject({ extended: false });
    expect((await windows(store)).map((s) => s.value)).toEqual([{ id: w!.value.id, mode: "full", ends_at: new Date(clock.now().getTime() + 2 * HOUR).toISOString() }]);
    await poll();
    expect(await reports()).toEqual([]);
    clock.advance(2 * HOUR);
    await poll();
    await poll();
    expect(await reports()).toEqual([expect.stringContaining(`[window ${w!.value.id}]`)]);
    expect(await windows(store)).toEqual([]);
  });

  it("gives at most one report per window id when the unit posts and clears around a start", async () => {
    const { clock, store, k, poll, reports, call } = await ending();
    await call("POST", "/api/v1/chat/keep-going/start", { hours: 1 });
    const [w] = await windows(store);
    const mark = `[window ${w!.value.id}]`;
    clock.advance(1_000);
    await endKeepGoing(store, { actor: OWNER, now: clock.now() });
    // The unit posts and clears between the start's read and its write.
    const racing = { listSettingOverrides: () => store.listSettingOverrides(), setSettingOverride: async (i: Parameters<FactoryStore["setSettingOverride"]>[0]) => { await poll(); return store.setSettingOverride(i); } };
    expect(await startAnswer(racing, { hours: 1, actor: OWNER, now: clock.now() })).toMatchObject({ window: { id: w!.value.id } });
    // The unit decided on the ended window, then the start wrote, then the unit posts and clears that id.
    await call("POST", "/api/v1/chat/keep-going/end", {});
    await poll();
    await call("POST", "/api/v1/chat/keep-going/start", { hours: 1 });
    await k.commit({ writes: [{ kind: "window_report", window_id: w!.value.id, text: "ended" }] });
    clock.advance(2 * HOUR);
    await poll();
    await poll();
    expect((await reports()).filter((r) => r.includes(mark))).toHaveLength(1);
  });
});

describe("who reads the window", () => {
  /** The files that read permission_window, as found when the chat's Keep going was built; tests and docs are not readers. */
  const READERS = [
    "src/controller/settings/permission-window.setting.ts",
    "src/controller/units/auto-window/auto-window.unit.ts",
    "src/controller/units/kernel.ts",
    "src/core/authorize.ts",
    "src/core/chat-keep-going.ts",
    "src/core/settings.ts",
    "src/shared/settings-keys.ts",
    "web/src/i18n/en/settings.ts",
    "web/src/views/settings/advanced-groups.ts",
  ];

  it("fails when a file outside the listed readers reads it: no run agent, worker, outbound or CLI command-table row", () => {
    const found = execFileSync("git", ["grep", "-l", KEY, "--", "src", "web/src", "scripts", "prompts"], { encoding: "utf8" }).split("\n").filter((f) => f !== "");
    expect(found).toContain("src/core/chat-keep-going.ts");
    for (const file of found) expect(READERS, file).toContain(file);
  });
});

describe("headless first", () => {
  it("declares the three capabilities in the chat's own list, and the page and the CLI call them", () => {
    const ids = CHAT.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["chat.keep-going", "chat.keep-going.start", "chat.keep-going.end"]));
    expect(CHAT.find((c) => c.id === "chat.keep-going")).toMatchObject({ method: "GET" });
    expect(CHAT.find((c) => c.id === "chat.keep-going.start")).toMatchObject({ method: "POST" });
    expect(CHAT.find((c) => c.id === "chat.keep-going.start")?.without_asking).toBeUndefined();
    const page = readFileSync("web/src/views/chat-keep-going.tsx", "utf8");
    expect(page).toMatch(/chatKeepGoing\b/);
    expect(page).toMatch(/chatKeepGoingEnd\b/);
    expect(readFileSync("web/src/views/chat-page.tsx", "utf8")).toContain("<ChatKeepGoing");
    const cli = readFileSync("src/cli/handlers/keep-going/keep-going.command.ts", "utf8");
    for (const id of ["chat.keep-going", "chat.keep-going.start", "chat.keep-going.end"]) expect(cli).toContain(`"${id}"`);
    expect(cli).not.toContain("/api/v1/");
    // No hand-written route: the path is only the registry's (and its generated client and document).
    const routes = execFileSync("git", ["grep", "-l", "/api/v1/chat/keep-going", "--", "src", "web/src"], { encoding: "utf8" }).split("\n").filter((f) => f !== "");
    for (const file of routes) expect(["src/api/capabilities/chat.ts", "web/src/api/generated.ts"], file).toContain(file);
  });
});
