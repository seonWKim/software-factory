// The guided `factory setup` (owner decision 2026-11-08; one step frame and a progress record since issue #501).
// Every step runs through `runStep` (src/setup.ts): a title, one line on why, its questions with their defaults
// (Enter takes one; `--yes` takes every default without reading the terminal), then a ✓ or ✗ line. The shared
// choices (the sync plugins) go to factory.config.json after a diff and a question; the mode and the auto-merge
// tier are runtime settings, set through `factory settings`. After each finished step its name goes to the
// progress record, so the next run offers to continue from the step that did not finish.

import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CliIdentity, CliWiring, FactoryStore, Loaded } from "../../command.js";
import { resolveSettings } from "../../../core/settings.js"; import { AUTO_MERGE_TIER_MAX, MODES, type Mode } from "../../../shared/settings-keys.js";
import { ProfileStore, checkDisplayName } from "../../../identity/index.js";
import { storeSql } from "../../../impl/store/sql/store-sql.js";
import {
  CONNECT_COMMANDS,
  type ConnectContext,
  MAX_TOKEN_DAYS,
  type SetupIo,
  type SetupState,
  type SetupStep,
  type StepResult,
  canaryStep,
  checksStep,
  connectCalendar,
  connectHooks,
  neededSecrets,
  openBrowser,
  pluginSetupStep,
  restoreOverrides,
  runStep,
  secretFileStep,
  secretsToPrompt,
  setSecret,
  teardownSaveDir,
} from "../../../setup.js";
import { type CommandCall, loadCommands } from "../../index.js";
import { gitOriginUrl, gitUserName, loadedIdentity, writeConfigFile } from "../../support.js";
import { type Ask, defaultsAsk, readHidden, terminalAsk } from "./ask.js";
import { applyChoices, configDiffLines, currentChoices, currentRepo, editConfigText, parseGithubRepo, parseRepoAnswer, parseSlackChannels, repoChanges } from "./config-edit.js";
import { MERGE_DRIVER, ensureMergeDriver } from "./merge-driver.js";
import { clearProgress, readProgress, writeProgress } from "./progress.js";

interface GuidedOptions {
  rotate: SetupState["rotate"];
  /** Take every default without asking. */
  yes: boolean;
}

/** The shared state plus the command context, for reloading the config and running `factory settings`. */
export interface GuidedState extends SetupState {
  ctx: CommandCall;
}

export async function guidedSetup(ctx: CommandCall, o: GuidedOptions): Promise<number> {
  if (!o.yes && !process.stdin.isTTY) {
    console.error("setup is interactive: run it in a terminal, or pass --yes to take every default");
    return 1;
  }
  const io = terminalIo(o.yes);
  const loaded = await ctx.load();
  const s: GuidedState = { loaded, github: loaded.config.local_only !== true, rotate: o.rotate, ctx };
  return runSetup(SETUP_STEPS, s, io);
}

/** The terminal, or under `--yes` every default: then nothing reads the terminal, not even for a secret. */
export function terminalIo(yes: boolean): SetupIo {
  return {
    ask: yes ? defaultsAsk() : terminalAsk(),
    secret: yes
      ? async () => {
          throw new Error("--yes never reads the terminal");
        }
      : readHidden,
    print: (line) => console.log(line),
  };
}

/**
 * Runs `steps` in order through the one step frame. A progress record from an earlier run that stopped offers
 * "Continue from step N?" (or start over). After each ✓ step the record gets its name; a step that says `stop`
 * ends the run there. When every step finished with ✓ the record is deleted. The exit code: 0 only then.
 */
export async function runSetup<S extends SetupState>(steps: readonly SetupStep<S>[], s: S, io: SetupIo): Promise<number> {
  let progress = (await readProgress(s.loaded.stateDir)) ?? { done: [] };
  const next = steps.findIndex((st) => !progress.done.includes(st.name));
  let from = 0;
  if (next > 0) {
    io.print(`The last setup run stopped before step ${next + 1} (${steps[next]!.title}).`);
    if ((await io.ask.choose(`Continue from step ${next + 1}?`, ["yes", "start over"] as const, "yes")) === "yes") {
      from = next;
      if (progress.github !== undefined) s.github = progress.github;
    }
  }
  if (from === 0) {
    progress = { done: [] };
    await clearProgress(s.loaded.stateDir);
  }
  const failed: number[] = [];
  for (let i = from; i < steps.length; i++) {
    const step = steps[i]!;
    const r = await runStep(i + 1, step, s, io);
    if (r.ok) {
      progress = { done: [...progress.done.filter((d) => d !== step.name), step.name], github: s.github };
      await writeProgress(s.loaded.stateDir, progress);
    } else failed.push(i + 1);
    if (r.stop) return 1;
  }
  if (failed.length > 0) {
    io.print(`\nSetup ended with ✗ at step ${failed.join(", ")}. Fix them, then run \`npm run setup\` again: it continues from step ${failed[0]}.`);
    return 1;
  }
  await clearProgress(s.loaded.stateDir);
  io.print(`\nReady. Start the factory with \`npm run factory -- dev\`, then label an issue "${s.loaded.config.intake_label}".`);
  return 0;
}

/** factory.config.json as text and parsed. */
async function readConfig(loaded: Loaded) {
  const text = await readFile(loaded.configFile, "utf8");
  return { text, raw: JSON.parse(text) as Record<string, never> };
}

/** Shows the change as a diff and writes it after a yes; a no keeps the file as it is and says `declined`. */
async function writeChoices(
  s: GuidedState,
  io: SetupIo,
  config: Awaited<ReturnType<typeof readConfig>>,
  changes: ReturnType<typeof applyChoices>,
  what: string,
  declined = "the steps below use your answers and the file as it is",
): Promise<StepResult> {
  const file = s.loaded.configFile;
  if (changes.size === 0) return { ok: true, line: `${what} (${file}: no change)` };
  io.print(`   Changes to ${file}:`);
  for (const line of configDiffLines(config.raw, changes)) io.print(`     ${line}`);
  if (!(await io.ask.yesNo("   Write them?", true))) {
    return { ok: true, line: `${what}; ${file} not written, ${declined}` };
  }
  const reloaded = await writeConfigFile(s.ctx.load, file, config.text, editConfigText(config.text, changes));
  if (typeof reloaded === "string") return { ok: false, stop: true, line: `refused by the config check, the file is unchanged: ${reloaded}` };
  s.loaded = reloaded;
  return { ok: true, line: `${what} (written to ${file})` };
}

const currentOf = (s: SetupState, raw: Record<string, never>) => currentChoices(raw, s.loaded.config.local_only !== true);

const pluginsStep: SetupStep<GuidedState> = {
  name: "plugins",
  title: "Plugins",
  why: "Local intake, specs, branches, review and merge always work. GitHub and Slack are optional sync plugins.",
  async run(s, io) {
    const config = await readConfig(s.loaded);
    const current = currentOf(s, config.raw);
    const github = await io.ask.yesNo("   Sync with GitHub (issues, labels, pushes and PRs)?", current.github);
    let repoAnswer: ReturnType<typeof parseRepoAnswer> = null;
    if (github) {
      const dflt = parseGithubRepo(await gitOriginUrl(s.loaded.root)) ?? currentRepo(config.raw);
      const answer = await io.ask.text(
        "   GitHub repository the factory works on (owner/name)",
        dflt ? `${dflt.owner}/${dflt.name}` : "",
        (a) => (parseRepoAnswer(a) ? null : "not owner/name (letters, digits, - . _)"),
      );
      repoAnswer = parseRepoAnswer(answer);
    }
    const slack = await io.ask.yesNo("   Take work from Slack threads?", current.slack);
    let channels = current.slack_channels;
    if (slack && (io.ask.interactive || channels.length === 0)) {
      const answer = await io.ask.text("   Slack channel IDs (C…, comma separated; SET_UP.md, Slack)", channels.join(", "), (a) => {
        const p = parseSlackChannels(a);
        return !p.ok ? `not a channel ID: ${p.bad}` : p.channels.length === 0 ? "at least one channel ID" : null;
      });
      const parsed = parseSlackChannels(answer);
      channels = parsed.ok ? parsed.channels : [];
    }
    const slackOn = slack && channels.length > 0;
    if (slack && !slackOn) io.print("   Slack stays off: no channel ID given");
    // The answer counts even when the diff is declined: GitHub off means no GitHub secret is asked or checked.
    s.github = github;
    const changes = applyChoices(config.raw, { github, slack: slackOn, slack_channels: channels });
    if (repoAnswer) for (const [k, v] of repoChanges(config.raw, repoAnswer)) changes.set(k, v);
    const what = `GitHub ${github ? "on" : "off"}, Slack ${slackOn ? "on" : "off"}`;
    const file = currentRepo(config.raw);
    const declined = github ? `the GitHub steps use ${file ? `${file.owner}/${file.name}` : "the repo the file names"}` : undefined;
    return writeChoices(s, io, config, changes, what, declined);
  },
};

/** What to do for a secret before its hidden prompt; a secret with no entry gets its purpose. */
function secretGuide(d: Awaited<ReturnType<typeof secretsToPrompt>>[number], repo: { owner: string; name: string }): string[] {
  if (d.name === "CLAUDE_CODE_OAUTH_TOKEN") {
    return [
      "   In a separate, plain terminal run:  claude setup-token",
      "   Sign in with your Claude subscription in the browser, then copy the token it prints (shown once).",
    ];
  }
  if (d.name === "GITHUB_TOKEN") {
    return [
      `   Open ${GITHUB_TOKEN_URL} and create a fine-grained token with:`,
      `     Expiration:          your choice locally; ≤ ${MAX_TOKEN_DAYS} days if the factory is shared`,
      `     Repository access:   Only select repositories → ${repo.owner}/${repo.name}`,
      "     Contents:            Read and write",
      "     Issues:              Read and write",
      "     Pull requests:       Read and write",
      "     Metadata:            Read-only (added automatically)",
      "     Everything else:     No access",
    ];
  }
  return [`   ${d.name}: ${d.purpose}`];
}

const GITHUB_TOKEN_URL = "https://github.com/settings/personal-access-tokens/new";

/**
 * Every secret the selected plugins declare (less GitHub's with GitHub off) that is missing or rotated, asked in
 * this run with hidden input. Under `--yes` nothing is read: the missing ones are the ✗ line.
 */
const secretsStep: SetupStep<GuidedState> = {
  name: "secrets",
  title: "Secrets",
  why: "The credentials the selected plugins declare; each missing one is asked with hidden input and written only to the secret file.",
  async run({ loaded, github, rotate, ctx }, io) {
    const declared = neededSecrets(loaded, github);
    io.print(`   Needed: ${declared.map((d) => d.name).join(", ") || "none"}`);
    let missing = await secretsToPrompt(declared, await new ctx.wiring.Plugins(loaded).secrets(), rotate);
    if (missing.length === 0) {
      if (!(await io.ask.yesNo("   Every needed secret is set. Replace one?", false))) return { ok: true, line: "every needed secret is set" };
      const options = declared.map((d) => d.name);
      if (options.length === 0) return { ok: true, line: "nothing to replace" };
      const name = await io.ask.choose("   Which one", options, options[0]!);
      missing = declared.filter((d) => d.name === name).slice(0, 1);
    } else if (!(await io.ask.yesNo(`   Paste ${missing.map((d) => d.name).join(", ")} now (hidden input)?`, io.ask.interactive))) {
      // The default is no under `--yes`: nothing is read from the terminal there.
      const how = io.ask.interactive ? "" : " under --yes";
      return { ok: false, line: `missing, not asked${how}: ${missing.map((d) => d.name).join(", ")} (run npm run setup in a terminal to paste them)` };
    }
    const names = missing.map((d) => d.name).join(", ");
    const left: string[] = [];
    for (const d of missing) {
      for (const line of secretGuide(d, loaded.config.repo)) io.print(line);
      if (d.name === "GITHUB_TOKEN") await openBrowser(GITHUB_TOKEN_URL);
      try {
        await setSecret(loaded.secretsFile, d.name, await io.secret(`   Paste ${d.name} (hidden): `));
        io.print(`   saved ${d.name}`);
      } catch (err) {
        io.print(`   ${err instanceof Error ? err.message : String(err)}`);
        left.push(d.name);
      }
    }
    return left.length === 0
      ? { ok: true, line: `saved ${names}` }
      : { ok: false, line: `still missing: ${left.join(", ")} (run npm run setup again to paste them)` };
  },
};

const databaseStep: SetupStep<GuidedState> = {
  name: "database",
  title: "Database",
  why: "Where the factory keeps its work: a SQLite file on this machine, no server.",
  async run(s, io) {
    if (!(await io.ask.yesNo(`   Create or update the SQLite store under ${join(s.loaded.stateDir, "db")}?`, true))) {
      return { ok: false, stop: true, line: "no store: the factory needs one (run npm run setup again)" };
    }
    const store = await openStore(s.loaded, io.print, s.ctx.wiring);
    if (!store) return { ok: false, stop: true, line: "the store is not ready: fix the line above, then run npm run setup again" };
    await store.close();
    return { ok: true, line: "SQLite store ready" };
  },
};

/** Puts back once the settings overrides a teardown saved (design 08-teardown); a store with settings keeps its own. */
const savedSettingsStep: SetupStep<GuidedState> = {
  name: "saved-settings", title: "Saved settings", why: "Runtime settings saved by a teardown come back once into a new store.",
  async run({ loaded, ctx }, io) {
    if (!(await io.ask.yesNo("   Restore the settings the last teardown saved, if this store has none?", true))) return { ok: true, line: "not restored" };
    const store = await openStore(loaded, io.print, ctx.wiring);
    if (!store) return { ok: false, line: "skipped: the store is not ready" };
    return { ok: true, line: await restoreOverrides(store, teardownSaveDir(loaded)).finally(() => store.close()) };
  },
};

/** Registers the person (`registerYou`): the ID, a display name, the owner claim. */
interface YouDeps {
  store: { claimOwner(user_id: CliIdentity["user"]): Promise<string> };
  profiles: Pick<ProfileStore, "get" | "set">;
  identity: CliIdentity;
  /** git user.name: the default name, never an ID. */
  gitName: string | null;
  ask: Pick<Ask, "text">;
  /** ISO time of the write. */
  now: string;
}

/**
 * "You" (owner decision 2026-11-08): the person's ID stays the CLI identity; setup asks for a display name, prefilled
 * from git user.name, and Identity stores it once against that ID. The first person becomes the owner, as on a first
 * writing command (design 08-permissions, One owner). `ok` false when nothing could be stored (the anonymous identity).
 */
export async function registerYou(d: YouDeps): Promise<{ ok: boolean; lines: string[] }> {
  const user = d.identity.user;
  if (d.identity.from === "anonymous") {
    return {
      ok: false,
      lines: [
        `   you are ${user}: nothing in this environment names you, so nothing is stored.`,
        "   Set git user.email (or cli_user in factory.config.json), then run `npm run setup` again.",
      ],
    };
  }
  const existing = await d.profiles.get(user);
  const answer = await d.ask.text("   Your display name (shown next to your ID in the CLI and UI)", existing?.display_name ?? d.gitName ?? "", (a) => {
    const c = checkDisplayName(a);
    return c.ok ? null : c.reason;
  });
  const checked = checkDisplayName(answer);
  const lines: string[] = [];
  if (checked.ok) {
    await d.profiles.set(user, checked.name, "self", d.now);
    lines.push(`   you are ${user} (from ${d.identity.from}), shown as "${checked.name}"`);
  } else {
    lines.push(`   you are ${user} (from ${d.identity.from}); no display name stored (${checked.reason}; git user.name is not set either)`);
  }
  const owner = await d.store.claimOwner(user);
  lines.push(owner === user ? "   you are the owner: you may approve and merge" : `   the owner is ${owner}: only the owner may send commands`);
  return { ok: true, lines };
}

const youStep: SetupStep<GuidedState> = {
  name: "you",
  title: "You",
  why: "Your display name, stored once against your ID; the first person to register becomes the owner.",
  async run({ loaded, ctx }, io) {
    const store = await openStore(loaded, io.print, ctx.wiring);
    if (!store) return { ok: false, line: "skipped: the store is not ready (run npm run migrate if the line above says so, then npm run setup)" };
    try {
      const r = await registerYou({
        store,
        profiles: new ProfileStore(storeSql(store)),
        identity: await loadedIdentity(loaded),
        gitName: await gitUserName(loaded.root),
        ask: io.ask,
        now: (await new ctx.wiring.Plugins(loaded).clock()).now().toISOString(),
      });
      for (const line of r.lines.slice(1)) io.print(line);
      return { ok: r.ok, line: r.lines[0]!.trim() };
    } finally {
      await store.close();
    }
  },
};

interface ModeChoice {
  mode: Mode;
  auto_merge_max_tier: number;
}

const BUILT_IN_MODE: ModeChoice = { mode: "manual", auto_merge_max_tier: 0 };

const modeStep: SetupStep<GuidedState> = {
  name: "mode",
  title: "Mode",
  why: "manual: a person approves every spec and merges every change. auto: the factory approves and merges below tier 4, off the gate list.",
  async run(s, io) {
    const now = (await currentMode(s.loaded, io.print, s.ctx.wiring)) ?? BUILT_IN_MODE;
    const mode = await io.ask.choose("   Mode", MODES, now.mode);
    const tiers = Array.from({ length: AUTO_MERGE_TIER_MAX + 1 }, (_, i) => String(i));
    const tier = Number(await io.ask.choose("   auto_merge_max_tier: the highest tier auto mode merges by itself (0: none)", tiers, String(now.auto_merge_max_tier)));
    return applyMode(s.ctx, s.loaded, { mode, auto_merge_max_tier: tier }, io.print);
  },
};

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

/** A setup step that opens the store and runs `add` with the machine's zone and the clock's time. */
function scheduleStep(name: string, title: string, why: string, question: string, add: (d: ImproveScheduleDeps) => Promise<StepResult>): SetupStep<GuidedState> {
  return {
    name, title, why,
    async run(s, io) {
      if (!(await io.ask.yesNo(question, true))) return { ok: false, line: "not checked (run npm run setup again)" };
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

const improveScheduleStep = scheduleStep(
  "improve-schedule", "Daily improve run", "With improver.daily_trigger off, a schedule queues the daily improve run instead of the controller.",
  "   Check the daily improve run schedule now?", addImproveSchedule,
);

const summaryScheduleStep = scheduleStep(
  "summary-schedules", "Morning and evening summaries", "Two schedules post what merged, what waits for you and what failed, at the summary times in Settings.",
  "   Check the summary schedules now?", addSummarySchedules,
);

/** Writes the `regen-api` merge driver into this repository's git config (design 05-dependencies). */
const mergeDriverStep: SetupStep<GuidedState> = {
  name: "merge-driver", title: "Merge driver", why: "Two items that both change the generated API files stop conflicting when their sources merge cleanly.",
  async run({ loaded }, io) {
    if (!(await io.ask.yesNo(`   Write the ${MERGE_DRIVER.name} merge driver into this repository's git config?`, true))) return { ok: true, line: "not written" };
    try {
      return { ok: true, line: (await ensureMergeDriver(loaded.root)) ? `${MERGE_DRIVER.name} written` : `${MERGE_DRIVER.name} already set` };
    } catch (err) {
      return { ok: false, line: `not written: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}` };
    }
  },
};

/** Every step of `npm run setup`, in order. A step's number is its place here, so it is the same on every run. */
export const SETUP_STEPS: readonly SetupStep<GuidedState>[] = [
  pluginsStep,
  secretFileStep,
  secretsStep,
  databaseStep,
  savedSettingsStep,
  youStep,
  modeStep,
  improveScheduleStep,
  summaryScheduleStep,
  pluginSetupStep,
  checksStep,
  canaryStep,
  mergeDriverStep,
];

/** The store, opened and migrated; null (with the reason printed) when it is not ready yet. */
async function openStore(loaded: Loaded, print: (line: string) => void, wiring: Pick<CliWiring, "buildStatsStore">) {
  await mkdir(join(loaded.stateDir, "db"), { recursive: true, mode: 0o700 });
  let store: FactoryStore | null = null;
  try {
    store = await wiring.buildStatsStore(loaded);
    await store.migrate();
    return store;
  } catch (err) {
    await store?.close();
    print(`   the store is not ready: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    return null;
  }
}

/** The global mode and auto-merge tier in effect (stored override, else the built-in default); null when the store is not ready. */
async function currentMode(loaded: Loaded, print: (line: string) => void, wiring: CliWiring): Promise<ModeChoice | null> {
  const store = await openStore(loaded, print, wiring);
  if (!store) return null;
  try {
    const g = resolveSettings(wiring.settingsBase(loaded), await store.listSettingOverrides()).global;
    return { mode: g.mode.value, auto_merge_max_tier: g.auto_merge_max_tier.value };
  } finally {
    await store.close();
  }
}

/** Sets each key that differs through `factory settings set`: the same approve_merge check and audit row. */
async function applyMode(ctx: CommandCall, loaded: Loaded, choice: ModeChoice, print: (line: string) => void): Promise<StepResult> {
  const now = await currentMode(loaded, print, ctx.wiring);
  if (now === null) return { ok: false, line: `mode not set; later: npm run factory -- settings set mode ${choice.mode}` };
  const settings = (await loadCommands()).get("settings")!;
  const later: string[] = [];
  for (const key of ["mode", "auto_merge_max_tier"] as const) {
    if (now[key] === choice[key]) continue;
    if ((await settings.run(["set", key, String(choice[key])], { ...ctx, name: "settings" })) !== 0) {
      later.push(`npm run factory -- settings set ${key} ${choice[key]}`);
    }
  }
  return later.length === 0
    ? { ok: true, line: `mode ${choice.mode}, auto_merge_max_tier ${choice.auto_merge_max_tier}` }
    : { ok: false, line: `not set; later: ${later.join("; ")}` };
}

export { CONNECT_COMMANDS };

type Clock = ConnectContext["clock"];

/** `factory setup <kind> <command>`, or with `disconnect` its `--disconnect` form. */
interface ConnectRequest {
  kind: string;
  command: string;
  disconnect: boolean;
}

/** The terminal, the browser and the Clock; tests fake all three. */
export interface ConnectDeps {
  io: SetupIo;
  openBrowser(url: string): Promise<void>;
  /** Absent: the configured Clock. */
  clock?: Clock;
}

/**
 * Connects (or disconnects) the plugin whose connect hook answers `setup <kind> <command>`, through the one flow the
 * dashboard runs too (src/setup.ts connectCalendar): a missing secret file stops it before anything runs; the hook
 * asks, signs in and stores its secrets; the plugin is listed in (or dropped from) the live `calendar` setting, other
 * names kept; on connect one sync of that plugin follows, printing how many events it read. Exit 0 or 1.
 */
export async function connectSetup(ctx: CommandCall, r: ConnectRequest, deps?: ConnectDeps): Promise<number> {
  if (!deps && !process.stdin.isTTY) {
    console.error(`setup ${r.kind} ${r.command} is interactive: run it in a terminal`);
    return 1;
  }
  const { io, clock: given } = deps ?? { io: terminalIo(false) };
  const loaded = await ctx.load();
  const found = connectHooks(loaded.registry).find((h) => h.kind === r.kind && h.hook.command === r.command);
  if (!found) {
    io.print(`setup: no plugin connects through "setup ${r.kind} ${r.command}"`);
    return 1;
  }
  const store = await openStore(loaded, io.print, ctx.wiring);
  if (!store) return 1;
  try {
    const out = await connectCalendar({
      loaded, store, name: found.name, disconnect: r.disconnect,
      actor: (await loadedIdentity(loaded)).user,
      clock: given ?? (await new ctx.wiring.Plugins(loaded).clock()),
      io: { ask: { yesNo: (q, d) => io.ask.yesNo(q, d), hidden: (p) => io.secret(p) }, print: io.print, openBrowser: deps?.openBrowser ?? openBrowser },
    });
    const key = loaded.registry[found.kind].configKey;
    const changed = out.listed.length !== out.was.length;
    io.print(`   ✓ ${changed ? `${r.disconnect ? "dropped" : "listed"} ${found.name} ${r.disconnect ? "from" : "in"} "${key}"` : `"${key}" unchanged`}: ${JSON.stringify(out.listed)} (a live setting, no restart)`);
    if (r.disconnect) return 0;
    if (!out.sync) io.print(`   ✓ ${found.name} synced in the last 5 minutes already; it syncs again when due`);
    else if (out.sync.ok) io.print(`   ✓ synced ${found.name}: read ${out.sync.events} events`);
    else io.print(`   ✗ sync of ${found.name} failed: ${out.sync.error}`);
    return out.sync && !out.sync.ok ? 1 : 0;
  } catch (err) {
    io.print(`   ✗ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    await store.close();
  }
}
