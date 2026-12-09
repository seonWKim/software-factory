// `extra_deny_paths` (design 05-sandbox.md): folders the owner adds to the built-in `deny_paths` in
// factory.config.json. Checked once at load: an entry is an absolute folder or starts with `~/`, has no glob, is
// not `/` or the home folder, and overlaps (either way, symlinks resolved) none of the repo, the run folders, the
// state folder or a declared toolchain cache. It only adds. Core does no I/O: the loader passes `real`.
// A run with entries set needs the OS sandbox: `osSandboxRunner` refuses it before its agent starts when there is none.

import type { AgentRunResult, AgentRunner } from "../shared/agent-runner.js";
import { isAbsolute, isUnder, normalize } from "../shared/tools/paths.js";

export const EXTRA_DENY_PATHS_KEY = "extra_deny_paths";

/** The characters that make an entry a glob: the guards match folders, never patterns. */
const GLOB = /[*?[{]/;

export interface ExtraDenyContext {
  /** The owner's HOME ("" when unset: a home-relative entry then stays relative and fails). */
  home: string;
  /** An entry with its home prefix expanded (config-values.ts `expandHome` in the loader). */
  expand: (p: string) => string;
  /** The real path of `p` when it exists, else null (fs.realpathSync in the loader). */
  real: (p: string) => string | null;
  /** The folders an entry may not overlap, each with the name the error gives it. */
  kept: readonly { name: string; path: string }[];
}

/** `p` with its longest existing part's symlinks resolved; the parts that do not exist yet are kept as written. */
function resolveExisting(p: string, real: ExtraDenyContext["real"]): string {
  const found = real(p);
  if (found !== null) return found;
  const cut = p.lastIndexOf("/");
  if (cut < 0 || p === "/") return p;
  const parent = resolveExisting(cut === 0 ? "/" : p.slice(0, cut), real);
  return `${parent.endsWith("/") ? parent : `${parent}/`}${p.slice(cut + 1)}`;
}

/**
 * The checked entries of `extra_deny_paths`: `paths` to append to `deny_paths` (each entry as written, normalized,
 * then its symlink-resolved form when that differs), and one problem per refused entry naming the key and the
 * entry (and, for an overlap, both paths). Absent: nothing.
 */
export function extraDenyPaths(raw: unknown, ctx: ExtraDenyContext): { paths: string[]; problems: string[] } {
  if (raw === undefined) return { paths: [], problems: [] };
  if (!Array.isArray(raw)) return { paths: [], problems: [`${EXTRA_DENY_PATHS_KEY} must be a list of absolute folders (or ~/ paths)`] };
  const paths: string[] = [], problems: string[] = [];
  const home = ctx.home === "" ? null : normalize(ctx.home);
  const realHome = home === null ? null : resolveExisting(home, ctx.real);
  const kept = ctx.kept.map((k) => ({ ...k, real: resolveExisting(normalize(k.path), ctx.real) }));
  (raw as unknown[]).forEach((entry, i) => {
    const at = `${EXTRA_DENY_PATHS_KEY}[${i}] ${JSON.stringify(entry) ?? String(entry)}`;
    if (typeof entry !== "string" || entry === "") return problems.push(`${at} must be an absolute folder (or start with ~/)`);
    if (GLOB.test(entry)) return problems.push(`${at} has a glob (*, ?, [ or {); list plain folders`);
    const expanded = ctx.expand(entry);
    if (!isAbsolute(expanded)) return problems.push(`${at} is relative; it must be absolute or start with ~/`);
    const p = normalize(expanded), r = resolveExisting(p, ctx.real);
    if (p === "/" || r === "/") return problems.push(`${at} is /, which would deny every file`);
    if (home !== null && (p === home || r === realHome)) return problems.push(`${at} is the home folder, which would deny every file in it`);
    const overlaps = kept.filter((k) => isUnder(r, k.real) || isUnder(k.real, r));
    for (const k of overlaps) problems.push(`${at} (${r}) overlaps the ${k.name} ${k.path}`);
    if (overlaps.length === 0) paths.push(...(r === p ? [p] : [p, r]));
    return undefined;
  });
  return { paths, problems };
}

/** The error code of a run refused because `extra_deny_paths` is set and the OS sandbox is not available. */
export const OS_SANDBOX_REQUIRED = "os_sandbox_required";

/**
 * `runner` as every agent run of the process gets it (load-config.ts extraDenyRunner, which compose.ts, golden,
 * skill-eval and canary runs build their runner through): with `extra_deny_paths` entries in `file`, it refuses every run, before it
 * starts, while `probe` says OS read denial is not enforced on this host: the extra folders are never left to the
 * shared tools' check alone. The probe runs at most once per process (changing `extra_deny_paths` takes a restart).
 * The refusal is a `failed` result whose error starts with `os_sandbox_required: `, with no usage. No entries:
 * `runner` itself.
 */
export function osSandboxRunner(file: { extra_deny_paths?: unknown }, runner: AgentRunner, probe: () => Promise<{ reads: { enforced: boolean; why: string } }>): AgentRunner {
  if (!Array.isArray(file.extra_deny_paths) || file.extra_deny_paths.length === 0) return runner;
  let answer: Promise<{ enforced: boolean; why: string }> | null = null;
  const refusal = (why: string): AgentRunResult => ({
    status: "failed", output: null, transcript: "", usage: { input_tokens: 0, output_tokens: 0, cost_usd: null },
    error: `${OS_SANDBOX_REQUIRED}: ${EXTRA_DENY_PATHS_KEY} is set and the OS sandbox is not available (${why}); the run was not started`,
  });
  return {
    run: async (spec) => {
      answer ??= probe().then((e) => e.reads, (err: unknown) => ({ enforced: false, why: err instanceof Error ? err.message : String(err) }));
      const a = await answer;
      return a.enforced ? runner.run(spec) : refusal(a.why);
    },
    ...(runner.exposes_tools === undefined ? {} : { exposes_tools: runner.exposes_tools }),
    ...(runner.runs_mcp_servers === undefined ? {} : { runs_mcp_servers: runner.runs_mcp_servers }),
    ...(runner.supports_tool_hooks === undefined ? {} : { supports_tool_hooks: runner.supports_tool_hooks }),
    ...(runner.hasSession ? { hasSession: (id: string) => runner.hasSession!(id) } : {}),
    ...(runner.removeSession ? { removeSession: (id: string) => runner.removeSession!(id) } : {}),
    ...(runner.listRunFiles ? { listRunFiles: () => runner.listRunFiles!() } : {}),
    ...(runner.removeRunFiles ? { removeRunFiles: (run_id: string) => runner.removeRunFiles!(run_id) } : {}),
  };
}
