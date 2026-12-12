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

/**
 * `ps -Ao rss=,comm=`: one "<rss KB> <executable path>" line per process. Resident bytes summed per base name; the
 * path's directories, and anything else, are dropped.
 */
export function parseResident(out: string): Map<string, number> {
  const byName = new Map<string, number>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = basename(m[2]!);
    byName.set(name, (byName.get(name) ?? 0) + Number(m[1]) * KB);
  }
  return byName;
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

/** The compressed bytes top printed for `name`: its own row, or a cut name `name` starts with; 0 when none. */
function compressedFor(name: string, compressed: ReadonlyMap<string, number>): number {
  const exact = compressed.get(name);
  if (exact !== undefined) return exact;
  if (name.length <= TOP_NAME_WIDTH) return 0;
  return compressed.get(name.slice(0, TOP_NAME_WIDTH)) ?? 0;
}

/** The TOP_N names with the most resident memory, each with its compressed memory, in whole MB. Inputs in bytes. */
export function topProcesses(resident: ReadonlyMap<string, number>, compressed: ReadonlyMap<string, number>): HostProcess[] {
  return [...resident]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_N)
    .map(([name, rss]) => ({ name, rss_mb: wholeMb(rss), compressed_mb: wholeMb(compressedFor(name, compressed)) }));
}

/** macOS: sysctl, ps, memory_pressure and top, run through `run` (runProcess in production) only when sampled. */
export class DarwinHostMetrics implements HostMetrics {
  constructor(private readonly run: CommandRunner) {}

  async sample(): Promise<HostSample | null> {
    try {
      const [swap, ps, pressure, top] = await Promise.all([
        this.stdout(["sysctl", "vm.swapusage"]),
        this.stdout(["ps", "-Ao", "rss=,comm="]),
        this.stdout(["memory_pressure"]),
        this.stdout(["top", "-l", "1", "-stats", "cmprs,command"]),
      ]);
      const s = swap === null ? null : parseSwap(swap);
      const free = pressure === null ? null : parseFreePercent(pressure);
      if (s === null || free === null || ps === null || top === null) return null;
      return { swap_used_mb: s.used_mb, swap_total_mb: s.total_mb, free_memory_percent: free, processes: topProcesses(parseResident(ps), parseCompressed(top)) };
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
