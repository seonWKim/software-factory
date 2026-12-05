// The arguments of `factory migrate` (npm run migrate) and the message it prints before applying.

/**
 * `contract`: only the contract migrations that drop `legacy_*` (RFC 0015 §12 D2); `contract-dry-run` prints what
 * they would do and changes nothing.
 */
type MigrateMode = "apply" | "status" | "dry-run" | "rehearse" | "contract" | "contract-dry-run";

export const SQLITE_MIGRATE_MESSAGE =
  "SQLite has no schema scripts: the factory applies additive migrations when it opens the database. `npm run migrate` applies the breaking ones (they rename tables, so a running factory drains first) and the data steps (project keys).";

/** The mode, and whether the owner waived the contract wait (`--waive-wait`, only with `--contract`). */
export interface MigrateArgs {
  readonly mode: MigrateMode;
  readonly waiveWait: boolean;
}

/**
 * `--status` / `--dry-run` / `--rehearse` / `--contract` / `--waive-wait` as arguments (`npm run migrate -- --status`)
 * or as npm config (`npm run migrate --status` sets npm_config_status).
 */
export function parseMigrateArgs(args: readonly string[], env: Record<string, string | undefined> = {}): MigrateArgs | { error: string } {
  const flag = (name: string) => args.includes(`--${name}`) || env[`npm_config_${name.replaceAll("-", "_")}`] === "true";
  const names = ["status", "dry-run", "rehearse", "contract"] as const;
  const unknown = args.filter((a) => a !== "--waive-wait" && !names.some((n) => a === `--${n}`));
  if (unknown.length > 0) return { error: `unknown argument: ${unknown.join(" ")} (use --status, --dry-run, --rehearse, --contract or --waive-wait)` };
  const modes = names.filter((m) => flag(m));
  const waiveWait = flag("waive-wait");
  if (waiveWait && !modes.includes("contract")) return { error: "--waive-wait goes only with --contract" };
  if (modes.length === 2 && modes[0] === "dry-run" && modes[1] === "contract") return { mode: "contract-dry-run", waiveWait };
  if (modes.length > 1) return { error: "use one of --status, --dry-run, --rehearse and --contract (only --contract goes with --dry-run)" };
  return { mode: modes[0] ?? "apply", waiveWait };
}
