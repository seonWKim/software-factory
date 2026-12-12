// Needs you's system actions (design §9 Status page, issue #311): a pending migration, a GitHub token expiring
// within 3 days, a claim or worker pause, and a revision mismatch, each with its command, in
// /api/v1/overview's `system_actions` and counted in `needs_you`. The poll asks GitHub nothing.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { chatEvalFailedAlert } from "../src/core/alarms.js"; import { ALERT_DEDUPE_MS } from "../src/shared/alerts.js";
import { migrationPendingError } from "../src/shared/updater.js";
import type { FactoryStatus } from "../src/ui/factory-status.js";
import { respond } from "../src/ui/server.js";
import { syncCalendars } from "../src/calendar/index.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import type { UiSettings } from "../src/ui/settings-api.js";
import { FakeCalendarSource } from "./calendar/fakes.js";
import { issue, system } from "./helpers/store.js";
import { REV_A, REV_B, codes, setup } from "./helpers/system-actions.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("system actions: none on a quiet factory", () => {
  it("an up-to-date store with no pause and equal revisions lists nothing", async () => {
    const { overview } = await setup({ revision: REV_A });
    const o = await overview(`?rev=${REV_A}`);
    expect(o.system_actions).toEqual([]);
    expect(o.needs_you).toBe(0);
    expect(o.server_rev).toBe(REV_A);
  });
});

describe("overview: unpushed local merges", () => {
  it("is the sum of waiting over all bases, and 0 when none wait", async () => {
    expect((await (await setup()).overview()).unpushed_merges).toBe(0);
    const backlogs = [{ base_ref: "main", waiting: 2, conflicts: null }, { base_ref: "dev", waiting: 1, conflicts: ["a.ts"] }];
    const o = await (await setup({ backlogs })).overview();
    expect(o.unpushed_merges).toBe(3);
    expect(o.needs_you).toBe(0);
  });
});

describe("system actions: pending migration", () => {
  it("a schema behind the code is listed with Migrate now and counts in needs_you", async () => {
    const { overview } = await setup({ version: { applied: 3, latest: 8 } });
    const o = await overview();
    expect(o.system_actions).toContainEqual({ code: "migration_pending", text: "Schema at version 3 of 8", command: "Migrate now, or factory migrate", until: null });
    expect(o.needs_you).toBe(1);
  });

  it("a store that refuses to open until migrate ran is listed too; another read error is not", async () => {
    expect(codes(await (await setup({ version: migrationPendingError("2 steps pending: run `npm run migrate`") })).overview())).toEqual(["migration_pending"]);
    expect(codes(await (await setup({ version: new Error("connect ECONNREFUSED") })).overview())).toEqual([]);
  });

  it("a supervisor whose update waits on the migration is listed", async () => {
    const factory = { state: "migration_pending", rev: REV_A, target_rev: REV_B, child_pid: 1, since: "x", pending: ["0031_x.sql"], workers: 1 } as FactoryStatus;
    const o = await (await setup({ factory })).overview();
    expect(o.system_actions).toMatchObject([{ code: "migration_pending", text: "The update to bbbbbbb waits for the migration (pending: 0031_x.sql)", command: "Migrate now, or factory migrate" }]);
  });
});

describe("system actions: GitHub token expiry from the last health run", () => {
  it("a token expiring within 3 days is listed with its rotate command; 3 days is not", async () => {
    for (const [days, listed] of [[0, true], [2, true], [3, false]] as const) {
      const { overview, health, d } = await setup({ checks: [{ ok: days >= 3, msg: "token", token_days: days }] });
      await health.report(d.scanner);
      const o = await overview();
      expect(codes(o).includes("token_expiring"), `${days} days`).toBe(listed);
      expect(o.github_token_days).toBe(days);
      if (listed) expect(o.system_actions.find((a) => a.code === "token_expiring")!.command).toBe("npm run setup -- --rotate-github");
    }
  });

  it("the overview poll makes no GitHub request and runs no health check; with no run yet the days are unknown", async () => {
    let requests = 0;
    vi.stubGlobal("fetch", async () => {
      requests++;
      return new Response("{}");
    });
    const { overview, health, d, runs } = await setup({ checks: [{ ok: false, warn: true, msg: "token", token_days: 1 }] });
    const before = await overview();
    expect(before.github_token_days).toBe("unknown");
    expect(codes(before)).not.toContain("token_expiring");
    await health.report(d.scanner);
    for (let i = 0; i < 3; i++) {
      const o = await overview();
      expect(o.system_actions.find((a) => a.code === "token_expiring")?.text).toBe("The GitHub token expires in 1 day");
    }
    expect(requests).toBe(0);
    // Only the one report above ran the checks: the polls read its result.
    expect(runs()).toBe(1);
  });
});

describe("system actions: an expired calendar sign-in", () => {
  /** The overview of a factory whose live `calendar` setting lists `connected`; `sync` runs one sync of google-calendar. */
  async function calendars(connected: string[]) {
    const s = await setup();
    s.d.settings = { calendar: { flow: { listed: async () => connected } }, env: {}, base: { file: {}, layers: { defaults: {}, projects: {} } } } as unknown as UiSettings;
    const source = new FakeCalendarSource();
    const sync = async (failWith: string | null) => {
      source.failWith = failWith;
      s.clock.advance(10 * 60_000);
      await syncCalendars(storeSql(s.store), [{ name: "google-calendar", source }], s.clock.now().getTime());
    };
    return { ...s, sync };
  }

  it("a sync that stored the reconnect error is one Needs-you row naming its calendar, gone after a good sync", async () => {
    const { overview, sync } = await calendars(["google-calendar"]);
    await sync("invalid_grant");
    const o = await overview();
    expect(o.system_actions).toEqual([{
      code: "calendar_reconnect", text: "The Google Calendar sign-in expired. Reconnect to sync again.", command: "Reconnect, or factory setup calendar google", until: null, calendar: "google-calendar",
    }]);
    expect(o.needs_you).toBe(1);
    await sync(null);
    const after = await overview();
    expect(after.system_actions).toEqual([]);
    expect(after.needs_you).toBe(0);
    // Another error, which a sign-in would not fix, and a calendar the owner disconnected ask for nothing.
    await sync("calendar provider unreachable");
    expect(codes(await overview())).toEqual([]);
    const gone = await calendars([]);
    await gone.sync("invalid_grant");
    expect(codes(await gone.overview())).toEqual([]);
  });
});

describe("system actions: open alarms", () => {
  it("each open alarm is listed and is its own Needs-you row: two alarms and the owner pause add 3 to needs_you", async () => {
    const { overview, store } = await setup();
    await store.recordAlert({ pattern: "repeated_error", pattern_key: "repeated_error:a", error_code: "checks_failed", count: 4, detail: null }, ALERT_DEDUPE_MS);
    await store.recordAlert({ pattern: "zero_tokens", pattern_key: "zero_tokens", error_code: "zero_tokens", count: 3, detail: null }, ALERT_DEDUPE_MS);
    await store.pauseWorkers({ all: true }, "local:me");
    const o = await overview();
    expect(codes(o).filter((c) => c === "alarm")).toHaveLength(2);
    expect(codes(o)).toContain("claim_pause");
    expect(o.needs_you).toBe(3);
  });
});

describe("system actions: an alarm's pattern, error code and red-main output", () => {
  it("each alarm carries its pattern and error code; a red_main alarm carries the failing tests and tail its detail keeps, and its text stays the sentence", async () => {
    const { overview, store } = await setup();
    const detail = JSON.stringify({ text: "`npm test` exited 1 on the new tip of `main`", failing_tests: ["tests/a.test.ts > adds"], output_tail: "FAIL tests/a.test.ts > adds" });
    await store.recordAlert({ pattern: "red_main", pattern_key: "red_main:abc", error_code: "red_main", count: 1, detail }, ALERT_DEDUPE_MS);
    await store.recordAlert({ pattern: "repeated_error", pattern_key: "repeated_error:a", error_code: "checks_failed", count: 4, detail: null }, ALERT_DEDUPE_MS);
    const alarms = (await overview()).system_actions.filter((a) => a.code === "alarm");
    const red = alarms.find((a) => a.pattern === "red_main")!;
    expect(red).toMatchObject({ error_code: "red_main", failing_tests: ["tests/a.test.ts > adds"], output_tail: "FAIL tests/a.test.ts > adds" });
    expect(red.text).toBe("Alarm: the base branch fails its checks on its own at `abc`; merge-queue changes wait until it moves: `npm test` exited 1 on the new tip of `main`");
    const repeated = alarms.find((a) => a.pattern === "repeated_error")!;
    expect(repeated.error_code).toBe("checks_failed");
    expect(repeated).not.toHaveProperty("failing_tests");
  });

  it("a red_main alarm stored before the output was kept (plain text detail) carries no tests and a null tail", async () => {
    const { overview, store } = await setup();
    await store.recordAlert({ pattern: "red_main", pattern_key: "red_main:abc", error_code: "red_main", count: 1, detail: "`npm test` exited 1" }, ALERT_DEDUPE_MS);
    const red = (await overview()).system_actions.find((a) => a.code === "alarm")!;
    expect(red).toMatchObject({ pattern: "red_main", failing_tests: [], output_tail: null });
    expect(red.text).toMatch(/: `npm test` exited 1$/);
  });
});

describe("system actions: a failed chat check's alarm (issue #915)", () => {
  /** What row text never holds (design-system/writing.md, No code names): env var names, commands, doc paths. */
  const CODE_NAMES = /[A-Z][A-Z0-9_]{3,}|docs\/|npm run|§/;

  it("keeps its plain sentence as the row text, links Health, and carries the raw error only as its detail", async () => {
    const { overview, store } = await setup();
    const raw = "Chat check failed today: the run stopped with an error: the questions file (docs/eval.md §2) is missing CHAT_EVAL_QUESTIONS (run: npm run eval:chat).";
    await store.recordAlert({ pattern: "chat_eval_failed", pattern_key: "chat_eval_failed:2026-11-27", error_code: "run_error", count: 0, detail: raw }, ALERT_DEDUPE_MS);
    const row = (await overview()).system_actions.find((a) => a.code === "alarm")!;
    expect(row.text).toBe("Alarm: the daily chat check failed, so chat answers may be wrong");
    expect(row.text).not.toMatch(CODE_NAMES);
    expect(row.command).toContain("/app/health?tab=chatcheck");
    expect(row.command).not.toMatch(CODE_NAMES);
    expect(row.detail).toBe(raw);
    expect(row).not.toHaveProperty("chat_check"); // a run that threw has no counts
  });

  it("a run below its bar carries its day, passed, total and bar, read from the stored alert (issue #930)", async () => {
    const { overview, store } = await setup();
    const { alert } = chatEvalFailedAlert("2026-11-29", { passed: 5, total: 12, bar: 8, results: [{ failure: "model_error" }] });
    await store.recordAlert(alert, ALERT_DEDUPE_MS);
    const row = (await overview()).system_actions.find((a) => a.code === "alarm")!;
    expect(row.chat_check).toEqual({ day: "2026-11-29", passed: 5, total: 12, bar: 8, top_failure: { reason: "the model did not finish", count: 1 } });
  });

  it("other alarms carry no separate detail: their sentence keeps it", async () => {
    const { overview, store } = await setup();
    await store.recordAlert({ pattern: "red_main", pattern_key: "red_main:abc", error_code: "red_main", count: 1, detail: "`npm test` exited 1" }, ALERT_DEDUPE_MS);
    expect((await overview()).system_actions.find((a) => a.code === "alarm")).not.toHaveProperty("detail");
  });
});

describe("system actions: the auto-stop alarm", () => {
  it("names the dashboard's Settings page and Turn auto back on first, `factory mode auto` after", async () => {
    const { overview, store } = await setup();
    await store.recordAlert({ pattern: "auto_stopped", pattern_key: "auto_stopped", error_code: "failure_alarm", count: 1, detail: null }, ALERT_DEDUPE_MS);
    const command = (await overview()).system_actions.find((a) => a.code === "alarm")!.command;
    expect(command).toContain("Turn auto back on in Settings (/app/settings)");
    expect(command.indexOf("/app/settings")).toBeLessThan(command.indexOf("factory mode auto"));
  });
});

describe("needs_you: the number of Needs-you rows (design 09-status-page)", () => {
  /** The levels the Tasks page's Needs you section lists (web/src/views/common.tsx `needsYou`): never stuck. */
  const WAITING = ["ready_to_merge", "needs_approval", "needs_you", "needs_triage"];

  /** An item moved to `patch` (a block on a person or the budget, or nothing). */
  async function item(store: FactoryStore, n: number, patch: Parameters<FactoryStore["transition"]>[0]["patch"]) {
    const { item } = await store.createWorkItem({ ...issue(n), title: `Item ${n}` }, system);
    await store.transition({ id: item.id, expected_version: item.version, patch, actor: system, reason: "seed" });
  }
  const alarm = (store: FactoryStore, code: string) =>
    store.recordAlert({ pattern: "repeated_error", pattern_key: `repeated_error:${code}`, error_code: code, count: 4, detail: null }, ALERT_DEDUPE_MS);

  /** The overview, checked against the rows the section lists for the same reads: the waiting items, then one per system action. */
  async function counted(s: Awaited<ReturnType<typeof setup>>) {
    await s.store.setSettingOverride({ key: "review_time", project: "", value: '""', actor: "local:owner" }); // every waiting item is a row: none held until review_time
    const o = await s.overview();
    const r = await respond(s.d, { method: "GET", url: "/api/v1/items", host: "127.0.0.1:4310" });
    const levels = (JSON.parse(r.body) as { items: { item_phase: string }[] }).items.map((i) => i.item_phase);
    expect(o.needs_you).toBe(levels.filter((l) => WAITING.includes(l)).length + o.system_actions.length);
    return { o, levels };
  }

  it("one waiting item and one open alarm give 2", async () => {
    const s = await setup();
    await item(s.store, 1, { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    await alarm(s.store, "checks_failed");
    expect((await counted(s)).o.needs_you).toBe(2);
  });

  it("waiting items only: each item blocked on a person or the budget is one row; a stuck item (nothing moves it) is none", async () => {
    const s = await setup();
    await item(s.store, 1, { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" });
    await item(s.store, 2, { stage: "RUNNING", blocked_on: "budget", blocked_reason: "budget_checkpoint" });
    await item(s.store, 3, { stage: "RUNNING" });
    const { o, levels } = await counted(s);
    expect(levels).toContain("stuck");
    expect(o.needs_you).toBe(2);
  });

  it("alarms only: two open alarms are two rows", async () => {
    const s = await setup();
    await alarm(s.store, "checks_failed");
    await alarm(s.store, "agent_error");
    expect((await counted(s)).o.needs_you).toBe(2);
  });

  it("non-alarm system actions: each counts once, and an alarm once more", async () => {
    const s = await setup({ version: { applied: 3, latest: 8 } });
    await s.store.pauseWorkers({ all: true }, "local:me");
    await s.store.pauseWorkers({ all: true }, "local:me");
    const before = await counted(s);
    expect(codes(before.o)).toEqual(["migration_pending", "claim_pause"]);
    expect(before.o.needs_you).toBe(2);
    await alarm(s.store, "checks_failed");
    expect((await counted(s)).o.needs_you).toBe(3);
  });
});
