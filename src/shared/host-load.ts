// Host load for the chat (system.load and the digest, overview.brief): the 1, 5 and 15 minute load averages, the cores
// they are read against, and the programs that use the most CPU, each with all its processes together. Processes come
// through an injected reader (the real one runs `ps` for command paths and CPU only, never arguments), so tests use a
// fake and never run `ps`.
import { execFile } from "node:child_process";
import { availableParallelism, loadavg } from "node:os";

export interface HostProcess { name: string; cpu_percent: number }
/** One program: its processes of one name, their number and CPU percent together (100 is one whole core). */
export interface HostProgram { name: string; processes: number; cpu_percent: number }
export interface HostLoad { load_1m: number; load_5m: number; load_15m: number; cores: number; top: HostProgram[] }
/** Where the process list comes from: `ps`-style rows, command names only. */
export type ProcessReader = () => Promise<HostProcess[]>;

export const TOP_PROGRAMS = 5;
/** The memory sample a load answer uses is at most this old: one is stored every 10 minutes. */
export const MEMORY_SAMPLE_MS = 30 * 60_000;
/** What an answer reads of a stored host sample. */
export interface MemorySample { free_memory_percent: number; swap_used_mb: number; swap_total_mb: number }

/** The real reader: `ps -A -o pcpu=,comm=`; comm is the executable path, named by programOf. Empty when `ps` fails. */
export const psReader: ProcessReader = () =>
  new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "pcpu=,comm="], { timeout: 5_000, maxBuffer: 4_000_000 }, (err, out) => resolve(err ? [] : parsePs(out)));
  });

/** A command path's program: the app it is in ("Google Chrome" for its helpers), the folder over `versions/` (claude's files are named by version), else its file name. */
function programOf(path: string): string {
  const app = /\/([^/]+)\.app\//.exec(path) ?? /\/([^/]+)\/versions\/[^/]+$/.exec(path);
  return app ? app[1]! : (path.split("/").pop() ?? "").split(/\s/)[0]!.replace(/^\((.+)\)$/, "$1"); // "(node)" is a node that is ending
}

/** Parse `pcpu comm` lines; the name is the program's, never an argument or a path. */
export function parsePs(out: string): HostProcess[] {
  const rows: HostProcess[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+(?:\.\d+)?)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = programOf(m[2]!);
    if (name !== "") rows.push({ name, cpu_percent: Number(m[1]) });
  }
  return rows;
}

/** The load averages, the cores and the top programs by CPU, highest first. `avg` and `cores` are injectable for tests. */
export async function readHostLoad(read: ProcessReader = psReader, avg: () => number[] = loadavg, cores: number = availableParallelism()): Promise<HostLoad> {
  const [a = 0, b = 0, c = 0] = avg();
  const programs = new Map<string, HostProgram>();
  for (const p of await read()) {
    const row = programs.get(p.name) ?? { name: p.name, processes: 0, cpu_percent: 0 };
    programs.set(p.name, { name: p.name, processes: row.processes + 1, cpu_percent: Math.round((row.cpu_percent + p.cpu_percent) * 10) / 10 });
  }
  return { load_1m: a, load_5m: b, load_15m: c, cores, top: [...programs.values()].sort((x, y) => y.cpu_percent - x.cpu_percent).slice(0, TOP_PROGRAMS) };
}

const one = (n: number): string => n.toFixed(1);

/** What the load means for this computer, and its memory as the newest stored sample has it, in sentences. */
export function loadWords(l: HostLoad, sample: MemorySample | null): string {
  const per = l.load_1m / l.cores;
  const means = per > 1 ? `overloaded, ${one(per)} times what the cores can run at once, so work is slow`
    : per > 0.7 ? `busy, ${Math.round(per * 100)}% of what the cores can run at once` : `light, ${Math.round(per * 100)}% of what the cores can run at once`;
  const memory = sample === null ? "Memory: not measured lately."
    : `Memory: ${sample.free_memory_percent}% free, ${one(sample.swap_used_mb / 1024)} of ${one(sample.swap_total_mb / 1024)} GB of swap in use.`;
  return `Load ${one(l.load_1m)} on ${l.cores} cores: ${means} (5 minutes ${one(l.load_5m)}, 15 minutes ${one(l.load_15m)}). ${memory}`;
}
