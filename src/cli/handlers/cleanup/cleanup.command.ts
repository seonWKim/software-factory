import { type CleanupStore, type CliWiring, type Loaded, defineCommand } from "../../command.js";

/**
 * `factory cleanup` (design 08-cleanup): this host's sweep of closed items' leftovers now, or (`dryRun`) what it would
 * remove and what it keeps, with each reason, changing nothing. Each printed line goes to `print`. Exit 0.
 */
async function runCleanup(wiring: CliWiring, loaded: Loaded, store: CleanupStore, dryRun: boolean, print: (line: string) => void): Promise<number> {
  const cleaner = await wiring.hostCleaner(loaded, store, await new wiring.Plugins(loaded).clock());
  if (!cleaner.enabled()) {
    print("cleanup: off (cleanup.enabled is false in factory.config.json). Nothing was removed.");
    return 0;
  }
  for (const line of wiring.cleanupReport(await cleaner.sweep({ dryRun }), dryRun)) print(line);
  return 0;
}

const FLAGS = ["--dry-run"];

export default defineCommand({
  names: ["cleanup"],
  usage: `  cleanup [--dry-run]
               removes this host's leftovers of closed items now: their run folders, merged local branches and the
               processes still running in those folders, once cleanup.keep_hours passed since the close; prints what
               it removed and what it kept, with why. The controller runs the same sweep daily.
               --dry-run  print what would go and what stays, change nothing`,
  async run(args, ctx) {
    const unknown = args.find((a) => !FLAGS.includes(a));
    if (unknown !== undefined) {
      console.error(`cleanup: unknown argument ${JSON.stringify(unknown)}\n${ctx.usage}`);
      return 1;
    }
    return ctx.withStore((store, loaded) => runCleanup(ctx.wiring, loaded, store, args.includes("--dry-run"), (line) => console.log(line)));
  },
});
