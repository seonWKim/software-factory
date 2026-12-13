import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type ResolveRepo, runProjectKeyStep } from "../../../impl/store/project-keys.js";
import { migrateSqlite, rehearseSqlite, sqlitePendingSteps } from "../../../impl/store/sqlite/rehearse.js";
import { DRAIN_MARGIN_MS } from "../../../shared/updater.js";
import { withDrain } from "../../../migrate-drain.js";
import { ensureDiscoveredTopicTables } from "../../../runtime/index.js";
import { type CommandContext, defineCommand } from "../../command.js";
import { SQLITE_MIGRATE_MESSAGE, parseMigrateArgs } from "./migrate-args.js";

export default defineCommand({
  names: ["migrate"],
  usage: `  migrate [--status | --dry-run | --rehearse | --contract [--dry-run]]
               SQLite: the breaking migrations, then the project-key data step (owner/name →
               github:<host>:<repo id>): --status lists the state and pending steps,
               --dry-run prints what would run and each row it would change, --rehearse runs them on a
               copy and checks no row was lost, no flag applies them (back up first) and then runs VACUUM,
               printing the bytes it freed. Last, the passport key step copies passport.key or
               SF_PASSPORT_KEY to the side that lacks it and reads it back; when they differ (another
               factory's key in the shared secret file) it changes neither and records this factory's own key
               in passport.key.own. The other commands
               refuse to start while steps or owner/name rows remain. --contract is your approval (the
               capability migrate.contract): it copies each legacy_* row missing from its current table,
               archives their rows to db/backups, then drops the legacy_* tables, at any age once the
               migrations that left them are applied; with --dry-run it prints each table, its row count
               and the rows it would copy, and changes nothing`,
  async run(argv, ctx) {
    const args = [...argv];
    // --json (with --status): one JSON line for the supervisor's check. --no-drain: apply without asking a
    // running `factory dev` to drain first (design: Self-update).
    const json = args.includes("--json");
    const noDrain = args.includes("--no-drain");
    const parsed = parseMigrateArgs(args.filter((a) => a !== "--json" && a !== "--no-drain"), process.env);
    if ("error" in parsed) {
      console.log(parsed.error);
      return 1;
    }
    const { mode } = parsed;
    if (json && mode !== "status") {
      console.log("--json goes with --status");
      return 1;
    }
    const loaded = await ctx.load();
    const file = join(loaded.stateDir, "db", "factory.db");
    // The passport key step (design 08-permissions): passport.key and SF_PASSPORT_KEY in step; off with no secret file.
    const passportKey = ctx.wiring.passportKeyStep(loaded);
    if (json) {
      // SQLite applies additive migrations on open: only breaking migrations and the data step are pending.
      const key = (await passportKey.pending()) ? [passportKey.name] : [];
      console.log(JSON.stringify({ pending: [...(await sqlitePendingSteps(file)), ...key] }));
      return 0;
    }
    const print = (line: string) => console.log(line);
    const run = async (): Promise<number> => {
      // The project-key data step (design 2026-11-01) asks GitHub only when owner/name rows are left.
      const resolveRepo = async (): Promise<ResolveRepo> => {
        const github = await new ctx.wiring.Plugins(loaded).githubApi();
        return (ownerName) => {
          const [owner = "", name = ""] = ownerName.split("/");
          return ctx.wiring.resolveProject(github, { owner, name });
        };
      };
      if (mode === "contract" || mode === "contract-dry-run") return contract(ctx, print, mode === "contract-dry-run");
      if (mode === "rehearse") return rehearseSqlite(file, print);
      print(SQLITE_MIGRATE_MESSAGE);
      await mkdir(join(loaded.stateDir, "db"), { recursive: true, mode: 0o700 });
      const store = await migrateSqlite(file, mode, {
        topicTables: (driver) => ensureDiscoveredTopicTables("sqlite", driver),
        projectKeys: (driver, m) => runProjectKeyStep(driver, resolveRepo, m, print),
      }, print);
      return Math.max(store, await passportKey.run(mode, print));
    };
    if (mode !== "apply" || noDrain) return run();
    const clock = await new ctx.wiring.Plugins(loaded).clock();
    return withDrain({ stateDir: loaded.stateDir, clock, print, timeoutMs: loaded.config.run_timeout_ms + DRAIN_MARGIN_MS }, run);
  },
});

/**
 * `--contract [--dry-run]`: the capability migrate.contract in process, as the CLI identity (RFC 0015 §12 D2, D4):
 * with --dry-run no confirm (the dry run), else the approval. Its lines print as they are made.
 */
async function contract(ctx: CommandContext, print: (line: string) => void, dryRun: boolean): Promise<number> {
  const [{ REGISTRY }, { registryWrite }, { Withholder }] = await Promise.all([
    import("../../../api/index.js"), import("../../../api/registry.js"), import("../../../ui/withhold.js"),
  ]);
  const parts = await ctx.wiring.buildUiParts(await ctx.load(), { identity: await ctx.identity() });
  try {
    const path = REGISTRY.capabilities.find((c) => c.id === "migrate.contract")!.path;
    const r = await registryWrite(REGISTRY, parts as unknown as import("../../../ui/server.js").ServerDeps, path, dryRun ? {} : { confirm: true }, new Withholder(parts.scanner));
    const v = r.value as { error?: string; lines?: string[]; applied?: string[]; dry_run?: { lines: string[]; contracts: unknown[] } };
    for (const line of v.lines ?? v.dry_run?.lines ?? []) print(line);
    if (r.status !== 200) {
      print(v.error ?? `refused (${r.status})`);
      return 1;
    }
    const done = v.applied ?? v.dry_run?.contracts.map((c) => (c as { id: string }).id) ?? [];
    print(done.length === 0 ? "contract: nothing to apply" : `contract: ${dryRun ? "would apply" : "applied"} ${done.join(", ")}`);
    return 0;
  } finally {
    await parts.close();
  }
}
