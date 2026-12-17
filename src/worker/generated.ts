// Generated files in a base merge (design 05-merge-conflict): a conflict in a `generated` file is not merged by an
// agent. The worker takes the branch side, finishes the merge, runs `generated_command` and commits only when it passed.
import { commandText, installStep, type GateEntry } from "../shared/checks.js";
import { isUnder } from "../shared/policy.js";
import { runChecks } from "../shared/run-checks.js";
import { cachedInstall } from "../shared/install-cache.js";
import { NO_HOOKS, RunFailure, WARM_FAILED } from "./support.js";
import type { Worker } from "./runner.js";

type Ctx = Pick<Worker, "cfg">;

/** Whether `path` is one of the config's `generated` paths: equal to an entry, or under an entry that ends in `/`. */
export function isGeneratedPath(w: Ctx, path: string): boolean {
  return (w.cfg.coordination?.generated ?? []).some((g) => isUnder(path, g));
}

/** `paths` without the generated ones (a generated conflict is not a learned conflict). */
export function withoutGenerated(w: Ctx, paths: readonly string[]): string[] {
  return paths.filter((p) => !isGeneratedPath(w, p));
}

/** `generated_command`, the argv that rebuilds the generated files; undefined when it is off. */
export function generatedCommand(w: Ctx): readonly string[] | undefined {
  return w.cfg.coordination?.generated_command;
}

/**
 * Whether the work in HEAD and in `ref` each changed a file outside the generated list since their fork: the
 * generated files then need a rebuild even when the merge had no conflict (the merge check). False with no command.
 */
export async function bothChangedSources(w: Pick<Worker, "cfg" | "git" | "gitRaw">, handle: Parameters<Worker["git"]>[0], ref: string): Promise<boolean> {
  if (!generatedCommand(w)) return false;
  const base = await w.gitRaw(handle, ["merge-base", "HEAD", ref]);
  if (base.exit_code !== 0) return false;
  const fork = base.stdout.trim();
  const changed = async (to: string) => withoutGenerated(w, (await w.git(handle, ["diff", "--name-only", "-z", "--no-renames", fork, to])).split("\0").filter(Boolean)).length > 0;
  return (await changed("HEAD")) && (await changed(ref));
}

/** Whether `generated_command` is set and every one of `conflicts` is a generated file (the update run takes the branch side only then). */
export function onlyGenerated(w: Ctx, conflicts: readonly string[]): boolean {
  return !!generatedCommand(w) && conflicts.length > 0 && conflicts.every((p) => isGeneratedPath(w, p));
}

/**
 * Takes the branch side (index stage 2) of each generated file in `conflicts`, written through `MergeIO` so it is
 * staged. `taken` are those; `rest` still need a merge. Nothing is taken without a `generated_command`, or for a file
 * the branch side has no text for (added or deleted on one side).
 */
export async function takeGenerated(w: Pick<Worker, "cfg" | "mergeIO">, handle: Parameters<Worker["mergeIO"]>[0], conflicts: readonly string[]): Promise<{ taken: string[]; rest: string[] }> {
  const taken: string[] = [];
  const rest: string[] = [];
  if (!generatedCommand(w)) return { taken, rest: [...conflicts] };
  const io = w.mergeIO(handle);
  for (const path of conflicts) {
    const text = isGeneratedPath(w, path) ? await io.stage(path, 2) : null;
    if (text === null) {
      rest.push(path);
      continue;
    }
    await io.write(path, text);
    taken.push(path);
  }
  return { taken, rest };
}

/**
 * After the branch side was taken (`taken` is not empty): the install step on the merged tree, `generated_command`,
 * then every generated path staged (the command may rewrite more than the conflicted ones). A failure aborts the merge (`git merge --abort`, then the tree back on HEAD) so
 * nothing half-merged is committed, and throws a RunFailure that names the command and how it ended.
 */
export async function rebuildGenerated(w: Pick<Worker, "cfg" | "d" | "gitRaw" | "slotEnv">, handle: Parameters<Worker["gitRaw"]>[0], taken: readonly string[], signal: AbortSignal = new AbortController().signal): Promise<void> {
  const command = generatedCommand(w);
  if (!command || taken.length === 0) return;
  // The slot env, as every other worker command gets (runner.ts): the rebuild must match the checks and not collide with other workers.
  const run = (commands: GateEntry[]) => runChecks({
    sandbox: w.d.sandbox, handle, commands, env: { ...w.d.toolEnv, ...w.slotEnv() }, timeout_ms: w.cfg.run_timeout_ms, signal, redact: [],
  });
  const abort = async () => {
    await w.gitRaw(handle, [...NO_HOOKS, "merge", "--abort"]);
    await w.gitRaw(handle, [...NO_HOOKS, "reset", "--quiet", "--hard", "HEAD"]);
  };
  const installed = await installStep(w.cfg.repo, run, (go) => cachedInstall(w, handle, go));
  if (installed?.failed) {
    await abort();
    throw new RunFailure(WARM_FAILED, `install \`${commandText(installed.failed.command)}\` ${installed.failed.how} before \`${commandText([...command])}\` rebuilt the generated files; nothing was committed`, true, installed.failed.tail ? { output_tail: installed.failed.tail } : {});
  }
  const round = await run([[...command]]);
  if (round.failed) {
    await abort();
    throw new RunFailure("generated_failed", `\`${commandText([...command])}\` ${round.failed.how} while rebuilding the generated files ${taken.join(", ")}; the merge was aborted and nothing was committed`.slice(0, 500), false, round.failed.tail ? { output_tail: round.failed.tail } : {});
  }
  for (const path of w.cfg.coordination?.generated ?? []) await w.gitRaw(handle, ["add", "-A", "--", path]);
}
