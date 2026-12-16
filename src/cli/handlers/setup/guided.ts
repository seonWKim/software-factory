// The guided `factory setup` (owner decision 2026-11-08; one step frame and a progress record since issue #501).
// Every step runs through `runStep` (src/setup.ts): a title, one line on why, its questions with their defaults
// (Enter takes one; `--yes` takes every default without reading the terminal), then a ✓ or ✗ line. The shared
// choices (the sync plugins) go to factory.config.json after a diff and a question; the mode and the auto-merge
// tier are runtime settings, set through `factory settings`. After each finished step its name goes to the
// progress record, so the next run offers to continue from the step that did not finish.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CliIdentity, CliWiring, Loaded } from "../../command.js";
import { resolveSettings } from "../../../core/settings.js"; import { AUTO_MERGE_TIER_MAX, MODES, type Mode } from "../../../shared/settings-keys.js";
import { ProfileStore, checkDisplayName } from "../../../identity/index.js";
import { storeSql } from "../../../impl/store/sql/store-sql.js";
import {
  CONNECT_COMMANDS,
  type ConnectContext,
  MAX_TOKEN_DAYS,
  type SetupState,
  canaryStep,
  checksStep,
  connectCalendar,
  connectHooks,
  neededSecrets,
  openBrowser,
  pluginSetupStep,
  restoreOverrides,
  secretFileStep,
  secretsToPrompt,
  setSecret,
  teardownSaveDir,
} from "../../../setup.js";
import { type CommandCall, loadCommands } from "../../index.js";
import { gitOriginUrl, gitUserName, loadedIdentity, writeConfigFile } from "../../support.js";
import { type Ask, defaultsAsk, readHidden, terminalAsk } from "./ask.js";
import { applyChoices, configDiffLines, currentChoices, currentRepo, editConfigText, parseGithubRepo, parseRepoAnswer, parseSlackChannels, repoChanges } from "./config-edit.js";
import { MERGE_DRIVER, mergeDriverStep } from "./merge-driver.js";
import { clearProgress, readProgress, writeProgress } from "./progress.js";
import { improveScheduleStep, summaryScheduleStep } from "./schedule-steps.js";
import {
  type SetupAnswers,
  type SetupIo,
  type SetupQuestion,
  type SetupStep,
  type StepResult,
  SetupRefusal,
  askQuestions,
  checkedRun,
  replayAsk,
  runStep,
  stepHeader,
  yesNoQuestion,
} from "./step.js";
import { openStore } from "./store.js";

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
 * A step with declared questions that is not secret asks them in the terminal first, then runs through `callStep`
 * with those answers: by default `runSetupStep` in process, the input the dashboard sends to `setup.step`. A secret
 * step, or one without declared questions, runs in the terminal as it asks.
 */
export async function runSetup(
  steps: readonly SetupStep<GuidedState>[],
  s: GuidedState,
  io: SetupIo,
  callStep: (name: string, answers: SetupAnswers) => Promise<StepResult> = (name, answers) => runSetupStep(name, answers, s, io.print, steps),
): Promise<number> {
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
    let r: StepResult;
    if (step.secret || !step.questions) r = await runStep(i + 1, step, s, io);
    else {
      stepHeader(i + 1, step, io.print);
      r = await callStep(step.name, await askQuestions(step.questions, (await step.defaults?.(s)) ?? {}, io.ask));
    }
    if (r.ok) progress = await recordDone(s.loaded.stateDir, progress.done, step.name, s.github);
    else failed.push(i + 1);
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

/** Writes `name` as the last done step (once) with the GitHub answer into the progress record; returns the record. */
export async function recordDone(stateDir: string, done: readonly string[], name: string, github: boolean) {
  const progress = { done: [...done.filter((d) => d !== name), name], github };
  await writeProgress(stateDir, progress);
  return progress;
}

/**
 * Runs the step `name` of `steps` once with `answers` by question id (`replayAsk`), through the step frame's check
 * (`checkedRun`), printing to `print`: what `setup.step` runs and what `runSetup` calls for each non-secret step.
 * Refuses (SetupRefusal) an unknown step, a secret one, one without declared questions, and an answer its question
 * does not take. Nothing here reads a secret: the io's hidden input throws.
 */
export async function runSetupStep(
  name: string,
  answers: SetupAnswers,
  state: GuidedState,
  print: (line: string) => void = () => undefined,
  steps: readonly SetupStep<GuidedState>[] = SETUP_STEPS,
): Promise<StepResult> {
  const step = steps.find((x) => x.name === name);
  if (!step) throw new SetupRefusal(`no setup step "${name}"`);
  if (step.secret || !step.questions) throw new SetupRefusal(`setup step "${name}" runs only in the terminal: npm run setup`);
  const io: SetupIo = {
    ask: replayAsk(step.questions, answers),
    secret: async () => {
      throw new Error("setup.step reads no secret");
    },
    print,
  };
  return checkedRun(step, state, io);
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
  if (!(await io.ask.yesNo(`   ${WRITE_QUESTION.prompt}`, true))) {
    return { ok: true, line: `${what}; ${file} not written, ${declined}` };
  }
  const reloaded = await writeConfigFile(s.ctx.load, file, config.text, editConfigText(config.text, changes));
  if (typeof reloaded === "string") return { ok: false, stop: true, line: `refused by the config check, the file is unchanged: ${reloaded}` };
  s.loaded = reloaded;
  return { ok: true, line: `${what} (written to ${file})` };
}

const currentOf = (s: SetupState, raw: Record<string, never>) => currentChoices(raw, s.loaded.config.local_only !== true);

/** The config write after the diff. Asked first, it answers the diff the step then shows. */
const WRITE_QUESTION = yesNoQuestion("write", "Write the changes to factory.config.json, if any?");

/** The Plugins step's questions, in the order it asks them. */
const PLUGINS_Q = {
  github: yesNoQuestion("github", "Sync with GitHub (issues, labels, pushes and PRs)?"),
  repo: {
    id: "repo", kind: "text", prompt: "GitHub repository the factory works on (owner/name)", default: "", when: { id: "github", is: "yes" },
    check: (a) => (parseRepoAnswer(a) ? null : "not owner/name (letters, digits, - . _)"),
  },
  slack: yesNoQuestion("slack", "Take work from Slack threads?", "no"),
  slack_channels: {
    id: "slack_channels", kind: "text", prompt: "Slack channel IDs (C…, comma separated; SET_UP.md, Slack)", default: "", when: { id: "slack", is: "yes" },
    check: (a) => {
      const p = parseSlackChannels(a);
      return !p.ok ? `not a channel ID: ${p.bad}` : p.channels.length === 0 ? "at least one channel ID" : null;
    },
  },
} satisfies Record<string, SetupQuestion>;

const yesNoText = (v: boolean) => (v ? "yes" : "no");

const pluginsStep: SetupStep<GuidedState> = {
  name: "plugins",
  title: "Plugins",
  why: "Local intake, specs, branches, review and merge always work. GitHub and Slack are optional sync plugins.",
  questions: [...Object.values(PLUGINS_Q), WRITE_QUESTION],
  async defaults(s) {
    const config = await readConfig(s.loaded);
    const current = currentOf(s, config.raw);
    const repo = parseGithubRepo(await gitOriginUrl(s.loaded.root)) ?? currentRepo(config.raw);
    return { github: yesNoText(current.github), repo: repo ? `${repo.owner}/${repo.name}` : "", slack: yesNoText(current.slack), slack_channels: current.slack_channels.join(", ") };
  },
  async run(s, io) {
    const config = await readConfig(s.loaded);
    const current = currentOf(s, config.raw);
    const dflt = await pluginsStep.defaults!(s);
    const github = await io.ask.yesNo(`   ${PLUGINS_Q.github.prompt}`, current.github);
    let repoAnswer: ReturnType<typeof parseRepoAnswer> = null;
    if (github) repoAnswer = parseRepoAnswer(await io.ask.text(`   ${PLUGINS_Q.repo.prompt}`, dflt.repo!, PLUGINS_Q.repo.check));
    const slack = await io.ask.yesNo(`   ${PLUGINS_Q.slack.prompt}`, current.slack);
    let channels = current.slack_channels;
    if (slack) {
      const answer = await io.ask.text(`   ${PLUGINS_Q.slack_channels.prompt}`, channels.join(", "), PLUGINS_Q.slack_channels.check);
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
  secret: true,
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

const DATABASE_Q = yesNoQuestion("create", "Create or update the SQLite store under the state folder?");

const databaseStep: SetupStep<GuidedState> = {
  name: "database",
  title: "Database",
  why: "Where the factory keeps its work: a SQLite file on this machine, no server.",
  questions: [DATABASE_Q],
  async run(s, io) {
    if (!(await io.ask.yesNo(`   ${DATABASE_Q.prompt}`, true))) {
      return { ok: false, stop: true, line: "no store: the factory needs one (run npm run setup again)" };
    }
    const store = await openStore(s.loaded, io.print, s.ctx.wiring);
    if (!store) return { ok: false, stop: true, line: "the store is not ready: fix the line above, then run npm run setup again" };
    await store.close();
    return { ok: true, line: `SQLite store ready under ${join(s.loaded.stateDir, "db")}` };
  },
};

const RESTORE_Q = yesNoQuestion("restore", "Restore the settings the last teardown saved, if this store has none?");

/** Puts back once the settings overrides a teardown saved (design 08-teardown); a store with settings keeps its own. */
const savedSettingsStep: SetupStep<GuidedState> = {
  name: "saved-settings", title: "Saved settings", why: "Runtime settings saved by a teardown come back once into a new store.",
  questions: [RESTORE_Q],
  async run({ loaded, ctx }, io) {
    if (!(await io.ask.yesNo(`   ${RESTORE_Q.prompt}`, true))) return { ok: true, line: "not restored" };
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

const NAME_Q: SetupQuestion = {
  id: "display_name", kind: "text", prompt: "Your display name (shown next to your ID in the CLI and UI)", default: "",
  check: (a) => {
    const c = checkDisplayName(a);
    return c.ok ? null : c.reason;
  },
};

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
  const answer = await d.ask.text(`   ${NAME_Q.prompt}`, existing?.display_name ?? d.gitName ?? "", NAME_Q.check);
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
  questions: [NAME_Q],
  /** The stored display name, else git user.name (what registerYou offers). */
  async defaults({ loaded, ctx }) {
    const store = await openStore(loaded, () => undefined, ctx.wiring);
    const stored = store && (await new ProfileStore(storeSql(store)).get((await loadedIdentity(loaded)).user).finally(() => store.close()));
    return { display_name: stored?.display_name ?? (await gitUserName(loaded.root)) ?? "" };
  },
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

const TIERS = Array.from({ length: AUTO_MERGE_TIER_MAX + 1 }, (_, i) => String(i));
const MODE_Q = {
  mode: { id: "mode", kind: "choose", prompt: "Mode", options: MODES, default: BUILT_IN_MODE.mode },
  tier: {
    id: "auto_merge_max_tier", kind: "choose", prompt: "auto_merge_max_tier: the highest tier auto mode merges by itself (0: none)", options: TIERS,
    default: String(BUILT_IN_MODE.auto_merge_max_tier),
  },
} satisfies Record<string, SetupQuestion>;

const modeStep: SetupStep<GuidedState> = {
  name: "mode",
  title: "Mode",
  why: "manual: a person approves every spec and merges every change. auto: the factory approves and merges below tier 4, off the gate list.",
  questions: Object.values(MODE_Q),
  async defaults(s) {
    const now = (await currentMode(s.loaded, () => undefined, s.ctx.wiring)) ?? BUILT_IN_MODE;
    return { mode: now.mode, auto_merge_max_tier: String(now.auto_merge_max_tier) };
  },
  async run(s, io) {
    const now = (await currentMode(s.loaded, io.print, s.ctx.wiring)) ?? BUILT_IN_MODE;
    const mode = await io.ask.choose(`   ${MODE_Q.mode.prompt}`, MODES, now.mode);
    const tier = Number(await io.ask.choose(`   ${MODE_Q.tier.prompt}`, TIERS, String(now.auto_merge_max_tier)));
    return applyMode(s.ctx, s.loaded, { mode, auto_merge_max_tier: tier }, io.print);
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
  // merge-driver.ts asks this one question; it is declared here, with the steps.
  { ...mergeDriverStep, questions: [yesNoQuestion("write", `Write the ${MERGE_DRIVER.name} merge driver into this repository's git config?`)] },
];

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
