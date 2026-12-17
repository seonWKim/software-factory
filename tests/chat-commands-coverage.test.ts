// Every owner or read capability is in the chat's `/` list (COMMANDS) or on NOT_IN_CHAT with a reason, so a new gap is a
// visible decision. Adding one of these to COMMANDS is a follow-up; then its entry leaves this list.
// @companion-of web/src/views/chat-commands.ts: remove the NOT_IN_CHAT entry of each capability COMMANDS now holds.
// @companion-of src/api/capabilities/*.ts: a new owner or read capability goes in COMMANDS or on NOT_IN_CHAT with a reason.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { COMMANDS } from "../web/src/views/chat-commands.js";

const E = (id: string, reason: string) => ({ id, reason });
const GAP = "an owner write the chat cannot do yet: a follow-up adds it to COMMANDS";
const PAGE = "a page's own control, not a question or request for the chat";
const CHAT = "the chat's own plumbing, used by the chat itself";

/** Every owner or read capability COMMANDS lacks on the day this test was written, one entry each, with why. */
const NOT_IN_CHAT: readonly { id: string; reason: string }[] = [
  E("appearance.read", "read by the page to paint itself; appearance.write is the chat's"),
  E("automation.run", "starts an automation run from its page"),
  E("browser.read", "the build agents' Browser tool; no chat command or page reads a site yet"),
  E("calendar.connect", "a sign-in flow that needs a browser page"),
  E("calendar.disconnect", PAGE),
  E("calendar.local-event-delete", GAP),
  E("calendar.local-event-edit", GAP),
  E("calendar.status", "the calendar page's connection state; calendar.events is the chat's"),
  E("calendar.sync", PAGE),
  E("chat.command", CHAT),
  E("chat.continue", CHAT),
  E("chat.decision", CHAT),
  E("chat.held", CHAT),
  E("chat.held-result", CHAT),
  E("chat.image", CHAT),
  E("chat.keep-going", "read by the chat page's status line"),
  E("chat.keep-going.end", "the chat page's End now button; never run from a chat turn"),
  E("chat.keep-going.start", "the model asks through a held card; the owner confirms it"),
  E("chat.mode", CHAT),
  E("chat.send", CHAT),
  E("chat.starters", CHAT),
  E("chat.transcript", CHAT),
  E("chat.turns", CHAT),
  E("chats.recent", "the chat list in the sidebar"),
  E("chats.remove", "the chat list in the sidebar"),
  E("commands.list", "feeds the page's command menu"),
  E("computer.cancel", "takes a queued run out of line by its run id; the chat reaches it through call_write, held for the owner"),
  E("computer.goal", "computer use is driven from its own page"),
  E("computer.progress", "computer use is driven from its own page"),
  E("computer.run", "computer use is driven from its own page"),
  E("computer.screenshot", "an image for the computer page"),
  E("contexts.files", "a file browser for the folders page"),
  E("contexts.set", GAP),
  E("coordinator.answer", "answered from the coordinator's own panel"),
  E("coordinator.status", "the coordinator panel's state"),
  E("data.ask", "the data page's own question box"),
  E("data.table", "a table viewer on the data page"),
  E("data.tables", "a table viewer on the data page"),
  E("day.clear", GAP),
  E("day.pair", "pairing needs a token shown on a page"),
  E("day.select-source", PAGE),
  E("day.set-source", PAGE),
  E("day.sources", PAGE),
  E("evals.list", "the evals page's list"),
  E("evals.write", "the evals page's editor"),
  E("items.attach", "a file upload from the item page"),
  E("items.changes", "the item page's diff view"),
  E("items.command", "the chat reaches item commands through its own tools"),
  E("items.get", "the item page's detail; items.list is the chat's"),
  E("items.graph", "the item page's graph view"),
  E("items.merged", "the item page's merge detail"),
  E("items.plan", "the item page's plan view"),
  E("items.plans", "the item page's plan view"),
  E("items.recheck", GAP),
  E("items.screenshot", "an image for the item page"),
  E("items.transcript", "the item page's run transcript"),
  E("land.branch", "a git action with a diff to see first"),
  E("logs.tail", "a log viewer page"),
  E("migrate.contract", "a store migration step the owner checks on its page"),
  E("migrate.contract-reject", "a store migration step the owner checks on its page"),
  E("migrate.run", "a store migration step the owner checks on its page"),
  E("model.credential-read", "a secret the chat must never see (guards G1-G6)"),
  E("model.credential-write", "a secret the chat must never see (guards G1-G6)"),
  E("notices.list", "the notices bell"),
  E("overview.read", "the overview page's data; overview.brief is the chat's"),
  E("packs.approvals", GAP),
  E("pages.capture", "a picture for the model, which the chat's page_capture tool takes; no / command shows one"),
  E("plugins.import", GAP),
  E("plugins.import-list", "the import page's list"),
  E("plugins.list", "the plugins page's list"),
  E("plugins.skills.apply", GAP),
  E("plugins.skills.refresh", PAGE),
  E("plugins.skills.remove", PAGE),
  E("plugins.skills.text", "the skill page's text"),
  E("projects.delete", "removes a project: confirmed on its page"),
  E("projects.folder", "a folder picker on the projects page"),
  E("projects.list", "the projects page's list"),
  E("projects.read-file", "the project file browser"),
  E("projects.tree", "the project file browser"),
  E("projects.write-file", "the project file editor"),
  E("routines.retired", "a retired routine's notice"),
  E("rules.dismiss-pushback", GAP),
  E("rules.edit", GAP),
  E("rules.entry", "the rules page's entry view; rules.list is the chat's"),
  E("rules.remember", "filed by the chat's remember_rule tool, held for the owner"),
  E("rules.skill-verdict", GAP),
  E("rules.verdict", GAP),
  E("schedules.delete", GAP),
  E("schedules.draft", "the schedule form's draft helper"),
  E("schedules.edit", GAP),
  E("schedules.improve", GAP),
  E("schedules.enable", GAP),
  E("schedules.run", GAP),
  E("schedules.runs", "the schedule page's run list"),
  E("schedules.suggestions", "the schedule page's suggestions"),
  E("schedules.today", "the schedule page's day view"),
  E("schedules.templates", "the schedule page's ready-made schedules"),
  E("session.read", "the page's own sign-in state"),
  E("session.release", "the page's own sign-out"),
  E("settings.set-steps-hosts", GAP),
  E("settings.steps-hosts", "the settings page's list of hosts"),
  E("settings.write", GAP),
  E("setup.state", "the setup dialog's step list and progress"),
  E("setup.step", "the setup dialog runs one step with its form answers"),
  E("suggestions.answer", GAP),
  E("supervisor.read", "the supervisor page's state"),
  E("supervisor.write", "the supervisor page's controls"),
  E("system.choose-path", "opens the folder window on the owner's Mac; the page's Choose folder button calls it"),
  E("tasks.body", "the task editor"),
  E("tasks.build", GAP),
  E("tasks.chat-build", "the chat reaches it through build_now, its own tool"),
  E("tasks.create-in-project", GAP),
  E("tasks.delete", GAP),
  E("tasks.done", GAP),
  E("tasks.edit", GAP),
  E("tasks.preview", "the task page's preview"),
  E("tasks.project", GAP),
  E("tasks.reopen", GAP),
  E("tasks.sub", GAP),
  E("workers.list", "the workers page's list"),
];

const covered = REGISTRY.capabilities.filter((c) => c.permission === "owner" || c.permission === "read");
const ids = new Set(REGISTRY.capabilities.map((c) => c.id));
const commandIds = new Set(COMMANDS.map((c) => c.id));

describe("the chat's / list covers the registry", () => {
  it("lists every owner or read capability in COMMANDS or NOT_IN_CHAT", () => {
    const listed = new Set(NOT_IN_CHAT.map((n) => n.id));
    const missing = covered.map((c) => c.id).filter((id) => !commandIds.has(id) && !listed.has(id));
    expect(missing).toEqual([]);
  });

  it("gives every NOT_IN_CHAT entry a reason", () => {
    expect(NOT_IN_CHAT.filter((n) => n.reason.trim() === "").map((n) => n.id)).toEqual([]);
  });

  it("holds no NOT_IN_CHAT id twice, unknown to the registry, or already in COMMANDS", () => {
    const list = NOT_IN_CHAT.map((n) => n.id);
    expect(list.filter((id, i) => list.indexOf(id) !== i)).toEqual([]);
    expect(list.filter((id) => !ids.has(id))).toEqual([]);
    expect(list.filter((id) => commandIds.has(id))).toEqual([]);
  });
});
