// Suggest golden cases (design 08-suggestions), a local script: `node scripts/suggest-golden.ts export [--days <n>]
// [--max <n>]` writes the owner's answered suggestions as cases under <state dir>/golden/suggest (never the repo);
// `node scripts/suggest-golden.ts replay --base <file>` replays them through the base prompt file, then the checkout's
// prompts/suggest.md, and prints the verdict (compareRates and GOLDEN_MARGIN from src/golden.ts). The work is in
// src/controller/units/schedule/plugins/suggest/suggest-golden.ts; this file only wires the configured store, LLM
// provider and egress scanner through the suggest run's own ports (suggestDeps). It holds no credential. Exit code: 1 on
// a failed verdict or an error, 0 otherwise. Not part of `npm test` and not wired into the merge gate.
// A module hook lets Node load the TypeScript sources (each relative `.js` import maps to its `.ts` file, compiled with
// the installed TypeScript), as scripts/chat-eval.mjs does.

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.endsWith(".ts")) {
      const tsUrl = new URL(specifier.slice(0, -".js".length) + ".ts", context.parentURL);
      if (!existsSync(fileURLToPath(new URL(specifier, context.parentURL))) && existsSync(fileURLToPath(tsUrl))) return { url: tsUrl.href, format: "module", shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("file:") || !url.endsWith(".ts") || url === import.meta.url) return next(url, context);
    const fileName = fileURLToPath(url);
    const { outputText } = ts.transpileModule(readFileSync(fileName, "utf8"), {
      fileName, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, verbatimModuleSyntax: true },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const src = (path: string) => import(`../src/${path}`);

const USAGE = "usage: node scripts/suggest-golden.ts export [--days <n>] [--max <n>] | replay --base <file>";

/** The command and its options; throws the usage on anything else. */
export function parseArgs(args: readonly string[]): { command: "export"; days?: number; max?: number } | { command: "replay"; base: string } {
  const [command, ...rest] = args;
  const opts = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]!, v = rest[i + 1];
    if (!k.startsWith("--") || v === undefined || v.startsWith("--")) throw new Error(USAGE);
    opts.set(k, v);
  }
  const count = (k: string) => {
    const v = opts.get(k);
    if (v === undefined) return undefined;
    if (!/^[1-9][0-9]*$/.test(v)) throw new Error(`${k} must be a positive integer`);
    return Number(v);
  };
  if (command === "export" && [...opts.keys()].every((k) => k === "--days" || k === "--max")) {
    const days = count("--days"), max = count("--max");
    return { command, ...(days !== undefined ? { days } : {}), ...(max !== undefined ? { max } : {}) };
  }
  if (command === "replay" && opts.size === 1 && opts.has("--base")) return { command, base: opts.get("--base")! };
  throw new Error(USAGE);
}

export async function main(args: readonly string[] = process.argv.slice(2), print: (line: string) => void = console.log): Promise<number> {
  const cmd = parseArgs(args);
  const [{ loadConfig }, { Plugins }, { SETTABLE_DEFAULTS }, { suggestDeps }, { SUGGEST_PROMPT }, golden, { GOLDEN_MARGIN, compareRates }] = await Promise.all([
    src("load-config.js"), src("plugin-set.js"), src("core/settings.js"), src("controller/units/schedule/plugins/suggest/suggest-deps.js"),
    src("controller/units/schedule/plugins/suggest/suggest-action.js"), src("controller/units/schedule/plugins/suggest/suggest-golden.js"), src("golden.js"),
  ]);
  const loaded = await loadConfig(process.cwd());
  const p = new Plugins(loaded);
  const secrets = await p.secrets();
  const clock = await p.clock();
  const scanner = await p.scanner(secrets);
  const settings = () => ({
    suggestions_max_per_run: (cmd.command === "export" ? cmd.max : undefined) ?? SETTABLE_DEFAULTS.suggestions_max_per_run,
    suggestions_window_days: (cmd.command === "export" ? cmd.days : undefined) ?? SETTABLE_DEFAULTS.suggestions_window_days,
  });
  if (cmd.command === "export") {
    const store = await p.store(secrets, clock);
    try {
      const s = await golden.exportSuggestCases(suggestDeps({ store, llm: null, scanner, settings, prompt: async () => null }), loaded.stateDir);
      print(`wrote ${s.written} cases to ${s.dir}; ${s.no_input} answered with no events or steps in their window; ${s.flagged} withheld by the egress scanner`);
      return 0;
    } finally {
      await store.close();
    }
  }
  const llm = await p.llm(secrets);
  const d = suggestDeps({ store: null as never, llm, scanner, settings, prompt: async () => null });
  const report = await golden.replaySuggestCases(
    { model: d.model, scan: d.scan, compare: compareRates, margin: GOLDEN_MARGIN, stateDir: loaded.stateDir, now: clock.now().toISOString() },
    { basePrompt: await readFile(resolve(cmd.base), "utf8"), headPrompt: await readFile(join(loaded.codeRoot, SUGGEST_PROMPT), "utf8") },
  );
  print(golden.formatSuggestCompare(report));
  return report.outcome === "fail" ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => { process.exitCode = code; }, (e: unknown) => { console.error((e as Error).message); process.exitCode = 1; });
}
