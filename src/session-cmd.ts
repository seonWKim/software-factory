// `factory session` (design §5, 2026-11-01): the CLI around src/core/session.ts. Open sessions are recorded under
// <state_dir>/sessions/. The person is the CLI identity (no network call); `--as <login>` maps a GitHub login to its account
// instead, only with the GitHub source on (design 05-interactive-sessions).

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { availableParallelism } from "node:os";
import { TestSlot } from "./worker/test-slot.js";
import { TEST_WORKERS_ENV, testWorkerShare } from "./worker/support.js";
import { testSlotCap } from "./worker/settings/test-slots.setting.js";
import { recordTestSlotWait } from "./impl/store/sql/test-slots.js";
import { INTERACTIVE } from "./shared/policy.js";
import type { Loaded, SessionParts } from "./compose.js";
import { cliUserConfig } from "./shared/cli-user-config.js";
import { type Logger, errorText } from "./shared/log.js";
import { Plugins } from "./plugin-set.js";
import { createPlugin, selectedSources } from "./plugins.js";
import { hostId } from "./runtime/host-id.js";
import { localIdentity } from "./core/local-cli.js"; import { type CliEnvironment, type CliIdentity, cliIdentity } from "./shared/cli-identity.js";
import { type IssueLookup, type SessionFile, type SessionFiles, type SessionResult, Sessions } from "./core/session.js";
import { ConsoleLogger } from "./impl/log/console-logger.js";
import { PassportToolBroker } from "./impl/broker/passport-broker.js";
import type { ToolBroker } from "./shared/tool-broker.js";
import { RunPassports } from "./worker/passports/run-passports.js";
import { baseEnv } from "./impl/process/run-process.js";
import type { UserId, WorkItemId } from "./shared/types.js";
import type { ExternalIdentity } from "./shared/auth-provider.js";
import type { KeepAwake } from "./shared/keep-awake.js";

export const SESSION_USAGE = `factory interactive start <issue number | work item id> [--spec <file> [--wait]] [--transcript <url>] [--as <github login>]
                    status | note [<text>] [--departure] [--tokens <n>] [--transcript <url>] | finish [--tokens <n>] | abandon [--tokens <n>] | release
  an interactive task: you handle the item in your own session (\`factory session\` is the same command)
  release: the owner ends the session as abandon does, through the session.release capability, so the runs it holds can start
  --departure: the note says what you built differently from the spec and why, quoting the done-when line exactly; it waits for the owner's yes
  --wait: on a NEW item, reserve it (triage skips it) and start once no running run shares its files (at most 2 hours)
  you act as the CLI identity (cli_user, else git user.email, else the OS user, else anonymous), with no GitHub call;
  --as <login>: act as that GitHub account instead, checked on GitHub (needs the github-issues source)
  status, note, finish, abandon and release take a work item id first, or use the only open interactive task here (SET_UP.md)`;

type SessionAction =
  | { cmd: "start"; target: string; spec?: string; transcript?: string; as?: string; wait?: true }
  | { cmd: "status"; id?: WorkItemId }
  | { cmd: "note"; id?: WorkItemId; text?: string; departure?: true; tokens?: number; transcript?: string }
  | { cmd: "finish" | "abandon"; id?: WorkItemId; tokens?: number }
  | { cmd: "release"; id?: WorkItemId };

const FLAGS = { start: ["--spec", "--transcript", "--as", "--wait"], status: [], note: ["--departure", "--tokens", "--transcript"], finish: ["--tokens"], abandon: ["--tokens"], release: [] };
/** Flags that take no value. */
const SWITCHES = ["--wait", "--departure"];
const ITEM_ID = /^wi_[A-Za-z0-9]+$/;

export function parseSessionArgs(args: readonly string[]): SessionAction | { error: string } {
  const [cmd, ...rest] = args;
  if (!cmd || !(cmd in FLAGS)) return { error: cmd ? `unknown session command: ${cmd}` : "missing session command" };
  const c = cmd as SessionAction["cmd"];
  const flags: Record<string, string> = {};
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) pos.push(a);
    else if (!(FLAGS[c] as readonly string[]).includes(a)) return { error: `${a} is not a flag of session ${c}` };
    else if (SWITCHES.includes(a)) flags[a] = "";
    else if (rest[i + 1] === undefined || rest[i + 1]!.startsWith("--")) return { error: `${a} needs a value` };
    else flags[a] = rest[++i]!;
  }
  const t = flags["--tokens"];
  if (t !== undefined && (!/^\d+$/.test(t) || !Number.isSafeInteger(Number(t)))) return { error: "--tokens takes a whole number of 0 or more" };
  const opt = (k: string, v: unknown) => (v === undefined ? {} : { [k]: v });
  const tokens = opt("tokens", t === undefined ? undefined : Number(t));
  const transcript = opt("transcript", flags["--transcript"]);
  const id = pos[0] !== undefined && ITEM_ID.test(pos[0]) ? (pos[0] as WorkItemId) : undefined;
  const after = id ? pos.slice(1) : pos;
  if (c === "start") {
    if (pos.length !== 1) return { error: "session start takes one issue number or work item id" };
    return { cmd: c, target: pos[0]!, ...opt("spec", flags["--spec"]), ...transcript, ...opt("as", flags["--as"]), ...opt("wait", flags["--wait"] === undefined ? undefined : true) };
  }
  if (c === "note") {
    const text = after.join(" ").trim();
    if (!text && t === undefined && flags["--transcript"] === undefined) return { error: "session note needs a text, --tokens or --transcript" };
    if (!text && flags["--departure"] !== undefined) return { error: "session note --departure needs a text" };
    return { cmd: c, ...opt("id", id), ...opt("text", text || undefined), ...opt("departure", flags["--departure"] === undefined ? undefined : true), ...tokens, ...transcript };
  }
  if (after.length > 0) return { error: `session ${c} takes at most a work item id` };
  return c === "status" || c === "release" ? { cmd: c, ...opt("id", id) } : { cmd: c, ...opt("id", id), ...tokens };
}

/** Open sessions as one owner-only JSON file per item under `dir`. A lease token, never a credential. */
export class FileSessionFiles implements SessionFiles {
  constructor(private readonly dir: string) {}

  private path(id: WorkItemId): string {
    if (!ITEM_ID.test(id)) throw new Error(`not a work item id: ${id}`);
    return join(this.dir, `${id}.json`);
  }
  async read(id: WorkItemId): Promise<SessionFile | null> {
    return ITEM_ID.test(id) ? readFile(this.path(id), "utf8").then((t) => JSON.parse(t) as SessionFile, () => null) : null;
  }
  async list(): Promise<SessionFile[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const files = await Promise.all(names.filter((n) => ITEM_ID.test(n.replace(/\.json$/, ""))).sort().map((n) => this.read(n.replace(/\.json$/, "") as WorkItemId)));
    return files.filter((f) => f !== null);
  }
  async write(file: SessionFile): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(this.path(file.work_item_id), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  }
  async remove(id: WorkItemId): Promise<void> {
    await rm(this.path(id), { force: true });
  }
}

interface SessionGitHub { request<T>(method: string, path: string, body?: unknown): Promise<T> }

/** The repo's issues, for `session start` on an issue with no work item. A pull request is not an issue here. */
export function githubIssues(github: SessionGitHub, repo: { owner: string; name: string }): IssueLookup {
  return {
    type: "github_issue",
    async issue(n) {
      type Issue = { title?: string; body?: string | null; html_url?: string; user?: { id?: number }; pull_request?: unknown };
      const r = await github.request<Issue>("GET", `/repos/${repo.owner}/${repo.name}/issues/${n}`).catch(() => null);
      if (!r || r.pull_request || typeof r.user?.id !== "number") return null;
      const link = r.html_url ?? `https://github.com/${repo.owner}/${repo.name}/issues/${n}`;
      return { source: { type: "github_issue", id: `${repo.owner}/${repo.name}#${n}`, link }, title: r.title ?? "", body: r.body ?? "", author: { provider: "github", subject: String(r.user.id) } };
    },
  };
}

/** The person's GitHub account from their login: its numeric id is the subject, as for a commenter. */
async function githubPerson(github: SessionGitHub, login: string): Promise<ExternalIdentity | null> {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) return null;
  const u = await github.request<{ id?: number }>("GET", `/users/${login}`).catch(() => null);
  return typeof u?.id === "number" ? { provider: "github", subject: String(u.id), login } : null;
}

const PROVIDERS: readonly string[] = ["github", "slack", "oidc"] satisfies readonly ExternalIdentity["provider"][];

/** The identity a CLI user ID stands for: `github:<id>` is that GitHub account, as a lookup would give; anything else is local. */
function cliPerson(user: UserId): ExternalIdentity {
  const at = user.indexOf(":");
  const provider = user.slice(0, at);
  return PROVIDERS.includes(provider) ? { provider: provider as ExternalIdentity["provider"], subject: user.slice(at + 1) } : localIdentity(user);
}

/** Who starts a session: the inputs of the CLI identity, and whether the GitHub source (`github-issues`) is on. */
export interface SessionWho { cliUser: UserId | null; env: CliEnvironment; githubSource: boolean }

/** `who` from the loaded config and the environment the CLI read. */
export function sessionWho(loaded: Loaded, env: CliEnvironment): SessionWho {
  return { cliUser: cliUserConfig(loaded.file), env, githubSource: selectedSources(loaded.plugins).includes("github-issues") };
}

/** The selected `plugins.awake`, built as the worker's is (design 05-interactive-sessions, 2026-11-21). */
export function sessionAwake(loaded: Loaded, clock: SessionParts["clock"]): Promise<KeepAwake> {
  return createPlugin(loaded.registry, "awake", loaded.plugins.awake, { ...new Plugins(loaded).base, clock });
}

/**
 * `stop` aborts on Ctrl-C: `start` stops keeping the lease, `finish` stops the test command. `start` holds `awake`
 * while it keeps the lease; `log` gets a hold or release that failed.
 */
interface SessionCmdDeps {
  sessions: Sessions; identity: CliIdentity; githubSource: boolean; github: SessionGitHub; readSpec(path: string): Promise<string>; print(line: string): void; stop: AbortSignal;
  awake: KeepAwake; log: Logger;
}

/** The person a start acts as: the CLI identity with no network call, or with `--as` the GitHub account of that login. */
async function startPerson(d: SessionCmdDeps, as: string | undefined): Promise<ExternalIdentity | { refuse: string }> {
  if (as === undefined) return cliPerson(d.identity.user);
  const without = `start without --as to act as ${d.identity.user}`;
  if (!d.githubSource) return { refuse: `refused: --as ${JSON.stringify(as)} needs the GitHub source: turn it on (add "github-issues" to plugins.source in factory.config.json), or ${without}` };
  return (await githubPerson(d.github, as)) ?? { refuse: `refused: no GitHub account ${JSON.stringify(as)} found: check the login, or ${without}` };
}

/** Runs one command; returns the exit code. `start` returns only when its heartbeat stops. `release` is the capability's (session.command.ts). */
export async function runSession(d: SessionCmdDeps, a: Exclude<SessionAction, { cmd: "release" }>): Promise<number> {
  const out = (r: SessionResult): number => {
    for (const l of r.lines) d.print(l);
    return r.ok ? 0 : 1;
  };
  if (a.cmd === "status") return out(await d.sessions.status(a.id));
  if (a.cmd === "note") return out(await d.sessions.note(a));
  if (a.cmd !== "start") return out(a.cmd === "finish" ? await d.sessions.finish({ ...a, signal: d.stop, progress: d.print }) : await d.sessions.abandon(a));
  const person = await startPerson(d, a.as);
  if ("refuse" in person) return out({ ok: false, lines: [person.refuse] });
  const spec = a.spec === undefined ? undefined : await d.readSpec(a.spec).catch(() => null);
  if (spec === null) return out({ ok: false, lines: [`refused: cannot read the --spec file ${a.spec}`] });
  const wait = a.wait ? { wait: true, signal: d.stop, progress: d.print } : {};
  const r = await d.sessions.start({ target: a.target, person, ...(spec !== undefined ? { spec } : {}), ...(a.transcript !== undefined ? { transcript: a.transcript } : {}), ...wait });
  const code = out(r);
  if (!r.ok || !r.file) return code;
  // Kept awake while the lease is held: a host sleep longer than lease_ms would end the session (session_lost).
  // Best effort, as for the worker: a hold or release that throws is a warning and the session goes on.
  const awake = (op: "hold" | "release") => d.awake[op]().catch((err: unknown) => d.log.warn(`keep-awake ${op} failed`, { error: errorText(err) }));
  await awake("hold");
  const why = await d.sessions.heartbeat(r.file, d.stop).finally(() => awake("release"));
  d.print(why === "stopped" ? "stopped keeping the lease; when it expires the reaper ends the session (session_lost) and the item is released" : "the session has ended");
  return 0;
}

/** The finish's host test slot: the worker's `TestSlot` with round `interactive`, the cap and lease live (absent: the host's cores and `config.lease_ms`), and SF_TEST_WORKERS as a worker's run gets it: the share of `cpus` at the start. */
export function finishSlot(p: Pick<SessionParts, "store" | "clock" | "config" | "live">, log: Logger, cpus = availableParallelism()): NonNullable<ConstructorParameters<typeof Sessions>[0]["slot"]> {
  const { store, clock, config, live } = p;
  const v = () => live?.values() ?? { test_slots: null, lease_ms: config.lease_ms };
  const cap = () => testSlotCap(v().test_slots, cpus);
  return (run_id, progress) => {
    const slot = new TestSlot({
      store, clock, test_command: config.repo.test_command, cap, lease_ms: () => v().lease_ms,
      recordWait: (holder, lease_ms) => recordTestSlotWait(store, clock.now(), { holder, lease_ms }),
      use: { attempt: 1, kind: INTERACTIVE, record: (u) => store.recordTestSlotUse(u) },
      warn: (msg, fields) => log.warn(msg, fields),
      on_wait: async () => progress?.(`waiting for a test slot: ${(await store.listTestSlotHolds()).length} of ${cap()} in use`),
    }, run_id);
    return {
      env: { [TEST_WORKERS_ENV]: String(testWorkerShare(cpus, cap(), INTERACTIVE)) },
      runChecks: (commands, signal, run, unwrap, round) => slot.runChecks(commands, signal, run, unwrap, round),
      renew: () => slot.renew(),
    };
  };
}

/**
 * The command's deps from the built parts and `who` (the CLI supplies the environment); the learned layer as a run's (08-settings).
 * The lease owner is never a worker id, so `workers pause` skips it. Both brokers sit behind G2: every call is checked
 * against the session run's passport, which this process mints from the lease token (design 05-interactive-sessions).
 */
export function sessionDeps(p: SessionParts, stateDir: string, stop: AbortSignal, who: SessionWho, awake: KeepAwake): SessionCmdDeps {
  const { owner, name } = p.config.repo;
  const log = new ConsoleLogger(p.clock, "session");
  const passports = new RunPassports(p.identity);
  const guard = (b: ToolBroker) => new PassportToolBroker(b, { checker: p.identity, passportOf: (run) => passports.passportOf(run) });
  const sessions = new Sessions({
    store: p.store, sandbox: p.sandbox, broker: guard(p.broker), local: { ...p.local, broker: guard(p.local.broker) }, passports,
    scanner: p.scanner, auth: p.auth, clock: p.clock, config: p.config, learned: p.learned,
    slot: finishSlot(p, log), install_cache: p.install_cache,
    log, files: new FileSessionFiles(join(stateDir, "sessions")), issues: githubIssues(p.github, { owner, name }),
    // The host part is this machine's stable host id: a finished session's push and PR go to `git:<host id>:<branch>`.
    toolEnv: baseEnv(), owner: `session:${hostId(stateDir)}:${process.pid}`,
  });
  return {
    sessions, identity: cliIdentity(who.cliUser, who.env), githubSource: who.githubSource, github: p.github, readSpec: (path) => readFile(path, "utf8"), print: (l) => console.log(l), stop,
    awake, log,
  };
}
