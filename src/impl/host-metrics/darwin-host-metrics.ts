import { basename } from "node:path";
import type { HostMetrics, HostProcess, HostSample } from "../../interfaces/host-metrics.js";
import type { CommandRunner } from "../../shared/updater.js";

/**
 * The commands' environment: macOS's own tool folders and the C locale, so the output parses the same on every
 * machine. Nothing else: no HOME, no inherited variable, no secret (stricter than baseEnv, which importing from
 * impl/process would add an adapter→adapter import, tests/architecture/kinds.test.ts).
 */
export const METRICS_ENV: Readonly<Record<string, string>> = { PATH: "/usr/sbin:/usr/bin:/bin", LANG: "C" };
/** A command that has not answered in this time counts as failed: the sample is null. */
const COMMAND_TIMEOUT_MS = 30_000;

const TOP_N = 5;
/** top prints at most this many characters of a process name. */
const TOP_NAME_WIDTH = 16;
const KB = 1024;
const MB = 1024 ** 2;
const UNITS: Record<string, number> = { B: 1, K: KB, M: MB, G: 1024 ** 3, T: 1024 ** 4 };

/** "622.94M", "3648K", "0B", "1139M+" (top marks a change with + or -) in bytes; null when not a size. */
function bytes(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([BKMGT])[+-]?$/.exec(text.trim());
  return m ? Number(m[1]) * UNITS[m[2]!]! : null;
}

/** Bytes in whole megabytes. */
function wholeMb(b: number): number {
  return Math.round(b / MB);
}

/** `sysctl vm.swapusage`: "vm.swapusage: total = 2048.00M  used = 622.94M  free = 1425.06M  (encrypted)", in whole MB. */
export function parseSwap(out: string): { used_mb: number; total_mb: number } | null {
  const total = /total = (\S+)/.exec(out);
  const used = /used = (\S+)/.exec(out);
  const t = total ? bytes(total[1]!) : null;
  const u = used ? bytes(used[1]!) : null;
  return t === null || u === null ? null : { used_mb: wholeMb(u), total_mb: wholeMb(t) };
}

/** `memory_pressure`: its "System-wide memory free percentage: 70%" line. */
export function parseFreePercent(out: string): number | null {
  const m = /System-wide memory free percentage:\s*(\d+)%/.exec(out);
  return m ? Number(m[1]) : null;
}

/** One process as ps lists it, its resident memory in bytes. */
export interface PsRow {
  pid: number;
  ppid: number;
  rss: number;
  started: string;
  name: string;
}

/**
 * `ps -Ao pid=,ppid=,rss=,lstart=,comm=`: one "<pid> <ppid> <rss KB> <Sat Dec 12 15:30:00 2026> <executable path>" line
 * per process. The path's directories are dropped; ps prints no arguments with comm.
 */
export function parseProcesses(out: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.+?)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), rss: Number(m[3]) * KB, started: m[4]!, name: basename(m[5]!) });
  }
  return rows;
}

/** The pids in `rows` whose parent chain reaches one of `roots`, the roots themselves not among them. */
function descendants(rows: readonly PsRow[], roots: readonly number[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r.pid]);
  const found = new Set<number>();
  const queue = [...roots];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    for (const c of children.get(pid) ?? []) {
      if (found.has(c)) continue;
      found.add(c);
      queue.push(c);
    }
  }
  return found;
}

/**
 * `top -l 1 -stats cmprs,command`: after its "CMPRS COMMAND" header, one "<size> <name>" row per process, the name cut
 * at 16 characters. Compressed bytes summed per printed name.
 */
export function parseCompressed(out: string): Map<string, number> {
  const byName = new Map<string, number>();
  const lines = out.split("\n");
  const header = lines.findIndex((l) => /^\s*CMPRS\s+COMMAND\s*$/.test(l));
  if (header < 0) return byName;
  for (const line of lines.slice(header + 1)) {
    const m = /^\s*(\S+)\s+(.+?)\s*$/.exec(line);
    const size = m ? bytes(m[1]!) : null;
    if (!m || size === null) continue;
    byName.set(m[2]!, (byName.get(m[2]!) ?? 0) + size);
  }
  return byName;
}

/**
 * The TOP_N processes with the most resident memory, in whole MB, without those started by `exclude_pids`. top gives
 * compressed memory per printed name only: it goes to the process of that name with the most resident memory, counted
 * before the exclusion so that a factory process's share never lands on another, and the rest get 0.
 */
export function topProcesses(rows: readonly PsRow[], compressed: ReadonlyMap<string, number>, exclude_pids: readonly number[]): HostProcess[] {
  const excluded = descendants(rows, exclude_pids);
  const unclaimed = new Map(compressed);
  return [...rows]
    .sort((a, b) => b.rss - a.rss || a.name.localeCompare(b.name) || a.pid - b.pid)
    .map((r) => {
      const printed = r.name.slice(0, TOP_NAME_WIDTH).trimEnd();
      const held = unclaimed.get(printed) ?? 0;
      unclaimed.delete(printed);
      return { pid: r.pid, started: r.started, name: r.name, rss_mb: wholeMb(r.rss), compressed_mb: wholeMb(held) };
    })
    .filter((p) => !excluded.has(p.pid))
    .slice(0, TOP_N);
}

/** macOS: sysctl, ps, memory_pressure and top, run through `run` (runProcess in production) only when sampled. */
export class DarwinHostMetrics implements HostMetrics {
  constructor(private readonly run: CommandRunner) {}

  async sample(exclude_pids: readonly number[]): Promise<HostSample | null> {
    try {
      const [swap, ps, pressure, top] = await Promise.all([
        this.stdout(["sysctl", "vm.swapusage"]),
        this.stdout(["ps", "-Ao", "pid=,ppid=,rss=,lstart=,comm="]),
        this.stdout(["memory_pressure"]),
        this.stdout(["top", "-l", "1", "-stats", "cmprs,command"]),
      ]);
      const s = swap === null ? null : parseSwap(swap);
      const free = pressure === null ? null : parseFreePercent(pressure);
      if (s === null || free === null || ps === null || top === null) return null;
      return { swap_used_mb: s.used_mb, swap_total_mb: s.total_mb, free_memory_percent: free, processes: topProcesses(parseProcesses(ps), parseCompressed(top), exclude_pids) };
    } catch {
      return null;
    }
  }

  /** The command's output; null when it did not exit 0. */
  private async stdout(cmd: readonly string[]): Promise<string | null> {
    const r = await this.run(cmd, { cwd: "/", env: METRICS_ENV, timeout_ms: COMMAND_TIMEOUT_MS });
    return r.exit_code === 0 ? r.stdout : null;
  }
}
