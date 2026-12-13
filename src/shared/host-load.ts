// Host load for the chat (system.load and the digest, overview.brief): the 1, 5 and 15 minute load averages, the cores
// they are read against, and the programs that use the most CPU, each with all its processes together. Processes come
// through an injected reader (the real one runs `ps` and `lsof`; arguments are read only to classify a process and never
// returned), so tests use a fake and never run them.
import { execFile } from "node:child_process";
import { availableParallelism, loadavg } from "node:os";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

/** What a process is for: a vitest run, a factory run (in a run folder), the factory itself, or something else. */
export type HostKind = "test run" | "run" | "factory" | "other";
/** One process: its program name, CPU, kind, checkout folder name and that checkout's branch (null when unknown). Never its arguments or environment. */
export interface HostProcess { name: string; cpu_percent: number; kind: HostKind; folder: string | null; branch: string | null }
/** One program of one kind: its processes, their CPU percent together (100 is one whole core), the checkout folder names, sorted, the items running there, and the places the words name: "for <item title>" for a checkout on an item's branch, else "in <folder>", sorted. */
export interface HostProgram { name: string; kind: HostKind; processes: number; cpu_percent: number; folders: string[]; items: string[]; places: string[] }
export interface HostLoad { load_1m: number; load_5m: number; load_15m: number; cores: number; top: HostProgram[] }
/** Where the process list comes from: rows already classified; arguments never leave the reader. */
export type ProcessReader = () => Promise<HostProcess[]>;
/** The title of the item whose running run is on a checkout's branch, when there is one. */
export type ItemLookup = (branch: string) => string | undefined;
/** What the lookup reads of an item with a running run. */
export interface RunningItem { id: string; title: string | null; head_branch: string | null }

/** A lookup over the running runs' items: a branch names an item when it is the item's head branch or ends in its id (`<branch_prefix><id>`); by title, else id. */
export function itemLookup(items: readonly RunningItem[]): ItemLookup {
  return (branch) => {
    const it = items.find((i) => i.head_branch === branch || branch === i.id || branch.endsWith(`/${i.id}`));
    return it === undefined ? undefined : (it.title ?? it.id);
  };
}

/** The part of the store runningItems reads; shared/ imports only shared/, so this is structural, not FactoryStore. */
export interface RunningItemsStore {
  listRunsByStatus(statuses: ["running"], limit: number): Promise<readonly { work_item_id: string }[]>;
  getWorkItem(id: string): Promise<RunningItem | null>;
}

/** The items of the store's running runs, each once (at most 100 runs). */
export async function runningItems(store: RunningItemsStore): Promise<RunningItem[]> {
  const ids = [...new Set((await store.listRunsByStatus(["running"], 100)).map((r) => r.work_item_id))];
  const items = await Promise.all(ids.map((id) => store.getWorkItem(id)));
  return items.filter((it) => it !== null).map((it) => ({ id: it.id, title: it.title, head_branch: it.head_branch }));
}

export const TOP_PROGRAMS = 5;
/** The memory sample a load answer uses is at most this old: one is stored every 10 minutes. */
export const MEMORY_SAMPLE_MS = 30 * 60_000;
/** What an answer reads of a stored host sample. */
export interface MemorySample { free_memory_percent: number; swap_used_mb: number; swap_total_mb: number }

const sh = (cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: 5_000, maxBuffer: 8_000_000 }, (err, out) => resolve(err && !out ? "" : out));
    } catch {
      resolve(""); // a program that cannot start (no lsof, a sandbox) gives no rows
    }
  });

/** The real reader: `ps` for names and CPU, `ps` for arguments (read here only to classify), `lsof -d cwd` for folders. Empty when `ps` fails. */
export const psReader: ProcessReader = async () => {
  const [comm, args, cwd] = await Promise.all([sh("ps", ["-A", "-o", "pid=,pcpu=,comm="]), sh("ps", ["-A", "-o", "pid=,args="]), sh("lsof", ["-n", "-P", "-d", "cwd", "-F", "pn"])]);
  const roots = new Set(cwd.split("\n").filter((l) => l.startsWith("n")).map((l) => checkoutRoot(l.slice(1))).filter((r) => r !== null));
  const branches = new Map<string, string>();
  await Promise.all([...roots].map(async (r) => {
    const b = await branchOf(r);
    if (b !== null) branches.set(r, b);
  }));
  return classifyProcesses(comm, args, cwd, process.pid, branches);
};

/** The branch a checkout is on, from its `.git/HEAD` (a clone) or the git folder its `.git` file names (a worktree); null when detached or unreadable. */
async function branchOf(root: string): Promise<string | null> {
  const dotGit = join(root, ".git");
  const file = await readFile(dotGit, "utf8").catch(() => null);
  const gitdir = file === null ? dotGit : /^gitdir:\s*(.+)$/m.exec(file)?.[1]?.trim();
  if (gitdir === undefined) return null;
  const head = await readFile(join(isAbsolute(gitdir) ? gitdir : join(root, gitdir), "HEAD"), "utf8").catch(() => "");
  return /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null;
}

/** A command path's program: the app it is in ("Safari" for its helpers), the folder over `versions/` (claude's files are named by version), else its file name. */
function programOf(path: string): string {
  const app = /\/([^/]+)\.app\//.exec(path) ?? /\/([^/]+)\/versions\/[^/]+$/.exec(path);
  return app ? app[1]! : (path.split("/").pop() ?? "").split(/\s/)[0]!.replace(/^\((.+)\)$/, "$1"); // "(node)" is a node that is ending
}

/** The checkout a working folder belongs to: the folder under a `.worktrees/<project>/` (or its `runs/` and `runs/.pool/`), else the folder's own name. */
export function checkoutOf(cwd: string): string {
  const m = /\/\.worktrees\/[^/]+\/(?:runs\/(?:\.pool\/)?)?([^/]+)/.exec(cwd);
  return m ? m[1]! : basename(cwd);
}

/** The checkout folder's path for a working folder under a `.worktrees/<project>/`, null elsewhere. */
export function checkoutRoot(cwd: string): string | null {
  return /^.*\/\.worktrees\/[^/]+\/(?:runs\/(?:\.pool\/)?)?[^/]+/.exec(cwd)?.[0] ?? null;
}

const isRunFolder =(cwd: string): boolean => /\/\.worktrees\/[^/]+\/runs\//.test(cwd);

/**
 * Parse `ps pid pcpu comm` and `ps pid args` and `lsof -F pn` outputs into rows, with `branches` (checkout root to branch). The
 * arguments are read here only to tell a vitest run; no row holds them.
 */
export function classifyProcesses(comm: string, args: string, lsof: string, ownPid: number, branches: ReadonlyMap<string, string> = new Map()): HostProcess[] {
  const argsOf = new Map<number, string>();
  for (const line of args.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) argsOf.set(Number(m[1]), m[2]!);
  }
  const cwdOf = new Map<number, string>();
  let pid = 0;
  for (const line of lsof.split("\n")) {
    if (line.startsWith("p")) pid = Number.parseInt(line.slice(1), 10);
    else if (line.startsWith("n") && pid > 0) cwdOf.set(pid, line.slice(1));
  }
  const rows: HostProcess[] = [];
  for (const line of comm.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+(?:\.\d+)?)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const id = Number(m[1]);
    const name = programOf(m[3]!);
    if (name === "") continue;
    const cwd = cwdOf.get(id);
    const kind: HostKind = /\bvitest\b/.test(argsOf.get(id) ?? "") ? "test run" : cwd !== undefined && isRunFolder(cwd) ? "run" : id === ownPid ? "factory" : "other";
    const root = cwd === undefined ? null : checkoutRoot(cwd);
    rows.push({ name, cpu_percent: Number(m[2]), kind, folder: cwd === undefined ? null : checkoutOf(cwd), branch: root === null ? null : (branches.get(root) ?? null) });
  }
  return rows;
}

/** The load averages, the cores and the top programs by CPU, highest first, grouped by name and kind. `avg`, `cores` and the item lookup are injectable. */
export async function readHostLoad(read: ProcessReader = psReader, avg: () => number[] = loadavg, cores: number = availableParallelism(), item: ItemLookup = () => undefined): Promise<HostLoad> {
  const [a = 0, b = 0, c = 0] = avg();
  const programs = new Map<string, HostProgram>();
  for (const p of await read()) {
    const key = `${p.kind}\0${p.name}`;
    const row = programs.get(key) ?? { name: p.name, kind: p.kind, processes: 0, cpu_percent: 0, folders: [], items: [], places: [] };
    const title = p.branch === null ? undefined : item(p.branch);
    const place = title !== undefined ? `for ${title}` : p.folder !== null ? `in ${p.folder}` : undefined;
    programs.set(key, {
      places: place === undefined || row.places.includes(place) ? row.places : [...row.places, place].sort(),
      ...row, processes: row.processes + 1, cpu_percent: Math.round((row.cpu_percent + p.cpu_percent) * 10) / 10,
      folders: p.folder === null || row.folders.includes(p.folder) ? row.folders : [...row.folders, p.folder].sort(),
      items: title === undefined || row.items.includes(title) ? row.items : [...row.items, title].sort(),
    });
  }
  return { load_1m: a, load_5m: b, load_15m: c, cores, top: [...programs.values()].sort((x, y) => y.cpu_percent - x.cpu_percent).slice(0, TOP_PROGRAMS) };
}

/** A program counts as heavy in the sentence from this CPU percent together (one core is 100). */
const HEAVY_PERCENT = 100;
const LABEL: Record<HostKind, string> = { "test run": "test runs", run: "runs", factory: "the factory", other: "not the factory's" };

/** `places` as words: the "for" parts, then the "in" parts, each led by its word once ("for A, B, in x, y"). */
function placeWords(places: readonly string[]): string {
  return ["for", "in"].map((w) => [w, places.filter((s) => s.startsWith(`${w} `)).map((s) => s.slice(w.length + 1))] as const)
    .filter(([, names]) => names.length > 0).map(([w, names]) => `${w} ${names.join(", ")}`).join(", ");
}

function heavyWords(p: HostProgram): string {
  const where = p.places.length > 0 ? ` ${placeWords(p.places)}` : "";
  return `${p.processes} ${p.name} (${LABEL[p.kind]}${where}) ${Math.round(p.cpu_percent)}%`;
}

const one = (n: number): string => n.toFixed(1);

/** What the load means for this computer, and its memory as the newest stored sample has it, in sentences. */
export function loadWords(l: HostLoad, sample: MemorySample | null): string {
  const per = l.load_1m / l.cores;
  const means = per > 1 ? `overloaded, ${one(per)} times what the cores can run at once, so work is slow`
    : per > 0.7 ? `busy, ${Math.round(per * 100)}% of what the cores can run at once` : `light, ${Math.round(per * 100)}% of what the cores can run at once`;
  const memory = sample === null ? "Memory: not measured lately."
    : `Memory: ${sample.free_memory_percent}% free, ${one(sample.swap_used_mb / 1024)} of ${one(sample.swap_total_mb / 1024)} GB of swap in use.`;
  const heavy = l.top.filter((p) => p.cpu_percent >= HEAVY_PERCENT).map(heavyWords);
  const using = heavy.length === 0 ? "" : ` Heaviest: ${heavy.join("; ")}.`;
  return `Load ${one(l.load_1m)} on ${l.cores} cores: ${means} (5 minutes ${one(l.load_5m)}, 15 minutes ${one(l.load_15m)}).${using} ${memory}`;
}
