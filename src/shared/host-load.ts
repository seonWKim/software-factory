// Host load for the chat's system.load read: the 1, 5 and 15 minute load averages and the busiest processes by CPU.
// Processes come through an injected reader (the real one runs `ps` for command names and CPU only, never arguments),
// so tests use a fake and never run `ps`.
import { execFile } from "node:child_process";
import { loadavg } from "node:os";

export interface HostProcess { name: string; cpu_percent: number }
export interface HostLoad { load_1m: number; load_5m: number; load_15m: number; top: HostProcess[] }
/** Where the process list comes from: `ps`-style rows, command names only. */
export type ProcessReader = () => Promise<HostProcess[]>;

export const TOP_PROCESSES = 5;

/** The real reader: `ps -A -o pcpu=,comm=`; comm is the executable path, cut to its base name. Empty when `ps` fails. */
export const psReader: ProcessReader = () =>
  new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "pcpu=,comm="], { timeout: 5_000, maxBuffer: 4_000_000 }, (err, out) => resolve(err ? [] : parsePs(out)));
  });

/** Parse `pcpu comm` lines; the name is the last path segment of the command, never an argument. */
export function parsePs(out: string): HostProcess[] {
  const rows: HostProcess[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+(?:\.\d+)?)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = (m[2]!.split("/").pop() ?? "").split(/\s/)[0]!;
    if (name !== "") rows.push({ name, cpu_percent: Number(m[1]) });
  }
  return rows;
}

/** The load averages and the top processes by CPU, highest first. `avg` is injectable for tests. */
export async function readHostLoad(read: ProcessReader = psReader, avg: () => number[] = loadavg): Promise<HostLoad> {
  const [a = 0, b = 0, c = 0] = avg();
  const top = (await read()).map((p) => ({ name: p.name, cpu_percent: p.cpu_percent })).sort((x, y) => y.cpu_percent - x.cpu_percent).slice(0, TOP_PROCESSES);
  return { load_1m: a, load_5m: b, load_15m: c, top };
}
