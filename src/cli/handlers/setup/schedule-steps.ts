// The two schedule steps of `factory setup` (design 08-schedules-actions): the daily improve run, and the morning
// and evening summaries. Each asks one question, then adds its schedules once.

import type { CliWiring, FactoryStore, Loaded } from "../../command.js";
import type { GuidedState } from "./guided.js";
import { type SetupStep, type StepResult, yesNoQuestion } from "./step.js";
import { openStore } from "./store.js";

type ScheduleInput = Parameters<CliWiring["addSchedule"]>[1];

/** A schedule only setup adds (design 08-schedules-actions): its ID, title, action and cadence. */
interface SetupSchedule {
  id: string;
  title: string;
  action: NonNullable<ScheduleInput["action"]>;
  cadence: ScheduleInput["cadence"];
  /** The cadence in words, for the line that says it was added. */
  when: string;
}

/** The schedule setup adds when `improver.daily_trigger` is off (design 08-schedules): it owns the daily improve run. */
const IMPROVE_SCHEDULE: SetupSchedule = {
  id: "improve-daily", title: "Daily improve run", action: { kind: "improve", settings: {} }, cadence: { kind: "daily", spec: "09:00" }, when: "daily at 09:00",
};

/**
 * The two summary schedules (design 08-schedules-actions): each fires every 15 minutes, and the summary action posts
 * only for the latest slot at or before its time, so a changed `summary_morning_time` or `summary_evening_time` still
 * moves the next post.
 */
const SUMMARY_SCHEDULES: readonly SetupSchedule[] = (["morning", "evening"] as const).map((part) => ({
  id: `summary-${part}`, title: `${part[0]!.toUpperCase()}${part.slice(1)} summary`, action: { kind: "summary", settings: {} },
  cadence: { kind: "interval", spec: "15" }, when: "every 15 minutes",
}));

interface SetupScheduleDeps {
  wiring: Pick<CliWiring, "addSchedule" | "dailyTriggerOn">;
  store: Pick<FactoryStore, "listSchedules" | "addSchedule" | "getOwner">;
  plugins: Pick<Loaded["plugins"], "schedule_action">;
  /** The machine's IANA zone: the schedule's wall clock. */
  zone: string;
  now: Date;
  print(line: string): void;
}

export interface ImproveScheduleDeps extends SetupScheduleDeps {
  config: Pick<Loaded["config"], "improver">;
}

/**
 * Adds `s` in `zone`, created by the owner, once: nothing when its ID is stored. A schedule runs only when
 * `plugins.schedule_action` is routed, so with none it warns and still adds it.
 */
async function addSetupSchedule(d: SetupScheduleDeps, s: SetupSchedule): Promise<StepResult> {
  if ((await d.store.listSchedules()).some((x) => x.id === s.id)) return { ok: true, line: `schedule ${s.id} is already stored` };
  const owner = await d.store.getOwner();
  if (owner === null) return { ok: false, line: "no owner yet: register in the You step, then run npm run setup again" };
  if (d.plugins.schedule_action !== "routed") {
    d.print(`   warning: plugins.schedule_action is not "routed", so ${s.id} does not run until it is`);
  }
  const { when, ...fields } = s;
  const r = await d.wiring.addSchedule(d.store, { ...fields, zone: d.zone, created_by: owner }, d.now);
  return r.ok ? { ok: true, line: `added schedule ${s.id} (${s.title}, ${when} ${d.zone})` } : { ok: false, line: `schedule ${s.id} not added: ${r.problem}` };
}

/**
 * Adds the Daily improve run schedule (ID `improve-daily`, action `improve`, daily at 09:00 in `zone`, created by the
 * owner) once, when `improver.daily_trigger` is off; nothing when the flag is on or the ID is stored.
 */
export async function addImproveSchedule(d: ImproveScheduleDeps): Promise<StepResult> {
  if (d.wiring.dailyTriggerOn(d.config.improver)) return { ok: true, line: "improver.daily_trigger is on: the controller queues the daily improve run, no schedule added" };
  return addSetupSchedule(d, IMPROVE_SCHEDULE);
}

/** Adds `summary-morning` and `summary-evening`, each once; stops at the first one not added. */
export async function addSummarySchedules(d: SetupScheduleDeps): Promise<StepResult> {
  const lines: string[] = [];
  for (const s of SUMMARY_SCHEDULES) {
    const r = await addSetupSchedule(d, s);
    if (!r.ok) return r;
    lines.push(r.line);
  }
  return { ok: true, line: lines.join("; ") };
}

/** A setup step that asks `question`, opens the store and runs `add` with the machine's zone and the clock's time. */
function scheduleStep(name: string, title: string, why: string, question: string, add: (d: ImproveScheduleDeps) => Promise<StepResult>): SetupStep<GuidedState> {
  return {
    name, title, why,
    questions: [yesNoQuestion("check", question)],
    async run(s, io) {
      if (!(await io.ask.yesNo(`   ${question}`, true))) return { ok: false, line: "not checked (run npm run setup again)" };
      const store = await openStore(s.loaded, io.print, s.ctx.wiring);
      if (!store) return { ok: false, line: "skipped: the store is not ready" };
      try {
        return await add({
          wiring: s.ctx.wiring, store, config: s.loaded.config, plugins: s.loaded.plugins, print: io.print,
          zone: Intl.DateTimeFormat().resolvedOptions().timeZone, now: (await new s.ctx.wiring.Plugins(s.loaded).clock()).now(),
        });
      } finally {
        await store.close();
      }
    },
  };
}

export const improveScheduleStep = scheduleStep(
  "improve-schedule", "Daily improve run", "With improver.daily_trigger off, a schedule queues the daily improve run instead of the controller.",
  "Check the daily improve run schedule now?", addImproveSchedule,
);

export const summaryScheduleStep = scheduleStep(
  "summary-schedules", "Morning and evening summaries", "Two schedules post what merged, what waits for you and what failed, at the summary times in Settings.",
  "Check the summary schedules now?", addSummarySchedules,
);
