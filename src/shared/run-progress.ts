import type { Sandbox, SandboxHandle } from "../shared/sandbox.js";
import type { RunOutputStore } from "../shared/stores/run-outputs.js";
import type { RunId } from "../shared/types.js";

/** The injected Clock, structurally: this file imports only shared/. */
interface Clock { now(): Date; sleep(ms: number, signal?: AbortSignal): Promise<void> }
type Store = Pick<RunOutputStore, "recordRunProgress">;

/** What the run folder listing reads: the sandbox and its tool env. A Worker's or a Sessions' deps satisfy it. */
interface ListCtx { readonly d: { readonly sandbox: Sandbox; readonly toolEnv: Readonly<Record<string, string>> } }

/**
 * The listing behind folderState: every file's path, size and change time under the run folder, from `find` and
 * `stat` (GNU flags first, then BSD), never git and never a shell. `.git/objects` and `node_modules` are skipped;
 * links are not followed.
 */
const FOLDER_FIND = ["find", ".", "(", "-path", "./.git/objects", "-o", "-name", "node_modules", ")", "-prune", "-o", "-type", "f", "-exec", "stat"];
const STAT_FORMATS = [["-c", "%n %s %Y"], ["-f", "%N %z %m"]];

/**
 * The run folder's state (its `sbx_<hex>` checkout) for the progress watch (design 05-restarts): each file's size and
 * modification time, from a plain listing. While the agent runs, the worker starts no git command there, since the
 * agent's .git/config may name a program (a clean filter, an include) before distrustAgentGit has removed it. Any
 * change to it is progress. Null when the folder cannot be listed: then that check is skipped. Never a failure.
 */
export async function folderState(w: ListCtx, handle: SandboxHandle): Promise<string | null> {
  for (const format of STAT_FORMATS) {
    const r = await w.d.sandbox.exec(handle, [...FOLDER_FIND, ...format, "{}", "+"], { env: w.d.toolEnv }).catch(() => null);
    if (r?.exit_code === 0) return r.stdout.split("\n").sort().join("\n");
  }
  return null;
}

/** At most one write of a run's last progress per this many ms; also the run folder check's period (design 05-restarts). */
export const PROGRESS_RECORD_MS = 30_000;

/**
 * The run's progress recorder for one agent step (design 05-restarts): called on model output, on a tool call start
 * with the tool's name, and on a run folder change. Stores the run's last progress time (and newest tool) through the
 * store, at once on the first call, then at most once per PROGRESS_RECORD_MS. A tool started inside that window is
 * not written; the next write carries the newest name. Best effort: a failed write lets the next call try.
 */
export function progressRecorder(d: { store: Store; clock: Clock }, run: { id: RunId; lease: { token: number } | null }): (tool?: string) => void {
  let last = -Infinity, tool: string | null = null;
  return (name) => {
    if (name) tool = name;
    const now = d.clock.now().getTime();
    if (!run.lease || now - last < PROGRESS_RECORD_MS) return;
    last = now;
    const carried = tool;
    tool = null;
    d.store.recordRunProgress(run.id, run.lease.token, carried).catch(() => { last = -Infinity; tool ??= carried; });
  };
}

/**
 * The run folder check (design 05-restarts): every PROGRESS_RECORD_MS of the injected clock, reads the folder's state
 * and calls `changed` when it differs from the last one read. The first read waits one period, so a step shorter than
 * that runs no listing. Stops when `signal` aborts. An unreadable state is skipped.
 */
export async function watchFolder(clock: Clock, signal: AbortSignal, read: () => Promise<string | null>, changed: () => void): Promise<void> {
  let before: string | null = null;
  while (!signal.aborted) {
    try {
      await clock.sleep(PROGRESS_RECORD_MS, signal);
    } catch {
      return;
    }
    const now = await read().catch(() => null);
    if (signal.aborted) return;
    if (now === null) continue;
    if (before !== null && now !== before) changed();
    before = now;
  }
}

/**
 * A tool call an interactive session handles (its finish's STORE_BRANCH): one direct write of progress with the tool's
 * name, since the finish runs in its own process. Best effort: a failed write never stops the call.
 */
export async function recordSessionTool(d: { store: Store }, file: { run_id: RunId; token: number }, tool: string): Promise<void> {
  await d.store.recordRunProgress(file.run_id, file.token, tool).catch(() => undefined);
}

/** An interactive session's progress watch: records progress on a run folder change until `signal` aborts or the returned stop is called. No git. */
export function watchSessionFolder(
  d: ListCtx["d"] & { store: Store; clock: Clock },
  file: { run_id: RunId; token: number; folder: Pick<SandboxHandle, "id" | "workdir"> }, signal: AbortSignal,
): () => void {
  const progress = progressRecorder(d, { id: file.run_id, lease: { token: file.token } });
  const done = new AbortController();
  void watchFolder(d.clock, AbortSignal.any([signal, done.signal]), () => folderState({ d }, file.folder), () => progress());
  return () => done.abort();
}
