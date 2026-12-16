import type { TestSelectionConfig } from "../shared/checks.js";
import type { TrustedGit } from "../shared/pre-push.js";
import { GREP_PATTERN, importersOf, isTest } from "./test-selection-graph.js";
import { grepOrNone, linkLiteralReads, READ_LINES, READ_PATTERN, readersOf } from "./test-selection-reads.js";

// Test selection (design 04-pre-push-gates, test tiers, owner decision 2026-12-05): a build's checks (the implement
// run's rounds, its Stop check and the interactive finish) and the merge check run the test command on the test files
// that can reach the diff's changed files, plus the always-run list. A test that reads a file or folder by a literal
// path reaches what it reads (the read rule, decided 2026-11-23); one whose read paths are all variables reaches the
// paths its string literals name, and is always picked when they name none (decided 2026-12-13). A changed file on the
// full list (`full`, global files such as package.json) or a hub runs the whole command, except at the Stop check, which never goes full (`goWhole:
// false`, decided 2026-12-07): there such a file is walked like any other. The full suite runs on main after merges, in batches
// (design 03-risk, batched full suite), so a test this graph cannot see is caught there.

/** Full: the whole test command, and why. Otherwise the test files (and always-run prefixes) to run, why, and the diff's files. */
export type TestSelection =
  | { full: true; reason: string }
  | { full: false; files: string[]; reason: string; changed: string[]; reads?: ReadPick[] };

/** A test picked because it reads a changed file: the path it reads, a folder ending in `/`. */
export interface ReadPick {
  test: string;
  path: string;
}

/** The folders the import graph reads. A changed file under none of them is no source or test file (docs, config). */
const GRAPH_ROOTS = ["src/", "web/src/", "tests/"] as const;
/**
 * The full list when `repo.test_selection.full` is absent: the package files, vitest's setup files (they run before
 * every test), the test and TypeScript config. A helper under tests/helpers/ is walked like a source file instead.
 */
export const DEFAULT_FULL = ["package.json", "package-lock.json", "tests/setup/", "vitest.config.*", "tsconfig*.json"];
const inGraph = (p: string) => GRAPH_ROOTS.some((r) => p.startsWith(r));

/** The full-list rule a changed file hits, as the reason; null when it hits none. */
export function fullReason(path: string, cfg: TestSelectionConfig): string | null {
  if (cfg.hubs.includes(path)) return `full: hub file ${path} changed`;
  const hit = cfg.full.find((f) => matchesFull(f, path));
  return hit === undefined ? null : `full: global file ${path} changed (full list: ${hit})`;
}

/**
 * Whether `path` is on a full-list entry: an entry ending in `/` is a folder prefix; an entry with `*` is a pattern
 * where `*` matches within one path segment; any other is that file. An entry with no `/` matches at the root only.
 */
export function matchesFull(entry: string, path: string): boolean {
  if (entry.endsWith("/")) return path.startsWith(entry);
  if (!entry.includes("*")) return path === entry;
  const re = new RegExp(`^${entry.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
  return re.test(path);
}


/**
 * The test files the `changed` files reach in the tree `git` reads, and the reads among them: each changed test file,
 * each importer walk (a test importer is picked, a hub is neither picked nor walked, any other is walked further) and
 * each changed file's readers under tests/ (readersOf, linkLiteralReads). selectTests and the merge queue's base-move
 * rule share it. `any_read` lists the tests that may read anything, whatever changed: never part of `tests`, because
 * they are in every selection, so the base-move rule would otherwise re-check after every base move.
 */
export async function reachedTests(git: TrustedGit, changed: readonly string[], cfg: TestSelectionConfig): Promise<{ tests: string[]; reads: ReadPick[]; any_read: string[] }> {
  const sources = changed.filter(inGraph);
  const all = (await git(["ls-files", "-z"])).split("\0").filter(Boolean);
  const tracked = new Set(all.filter(inGraph));
  // A deleted file is no longer tracked, yet its importers and readers still name it.
  const known = new Set([...tracked, ...sources]);
  const importers = sources.length === 0 ? new Map<string, Set<string>>() : importersOf(await grepOrNone(git, ["-z", "-I", "-E", GREP_PATTERN, "--", ...GRAPH_ROOTS]), known);
  // The read scan: one grep lists the files under tests/ making a read call, one more returns their lines. A test
  // reads files outside the import graph too (docs/, prompts/), so every changed file's readers count.
  const reading = (await grepOrNone(git, ["-l", "-z", "-I", "-E", READ_PATTERN, "--", "tests/"])).split("\0").filter(Boolean);
  const scan = reading.length === 0 ? "" : await grepOrNone(git, ["-z", "-I", "-E", READ_LINES, "--", ...reading]);
  const readable = new Set([...all, ...changed]);
  const readers = readersOf(scan, readable);
  const any_read = await linkLiteralReads(git, scan, readable, readers);
  const picked = new Set(sources.filter((p) => isTest(p) && tracked.has(p)));
  const seen = new Set(sources);
  const queue = [...sources];
  // A read reaches only the text of the file it reads, so only a changed file's readers are picked or walked.
  const reads: ReadPick[] = [];
  for (const file of changed) {
    for (const [from, path] of readers.get(file) ?? []) {
      if (seen.has(from)) continue;
      seen.add(from);
      if (isTest(from)) {
        picked.add(from);
        reads.push({ test: from, path });
      } else if (!cfg.hubs.includes(from)) queue.push(from);
    }
  }
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const from of importers.get(next) ?? []) {
      if (seen.has(from)) continue;
      seen.add(from);
      if (isTest(from)) picked.add(from);
      else if (!cfg.hubs.includes(from)) queue.push(from);
    }
  }
  return { tests: [...picked].sort(), reads, any_read };
}

/**
 * The selection for the diff of HEAD against `baseSha` (the three-dot diff the scope gate reads; in the merge check,
 * HEAD is the merged result). A changed hub or a changed file on the full list (`cfg.full`, matchesFull): full. Otherwise each
 * changed test file is picked, and each changed file's importers are walked: a test importer is picked, a hub is
 * neither picked nor walked, any other is walked further. Each changed file's readers under tests/ (readersOf) are
 * treated the same way, named in `reads`. The tests that may read anything (`any_read`) and the always-run list are
 * added. `goWhole: false` (the Stop check) turns off the full rule: a changed hub or full-list file is then an ordinary changed file, its importers walked.
 */
export async function selectTests(git: TrustedGit, baseSha: string, cfg: TestSelectionConfig, opts: { goWhole?: boolean } = {}): Promise<TestSelection> {
  const changed = (await git(["diff", "--name-only", "-z", "--no-renames", `${baseSha}...HEAD`])).split("\0").filter(Boolean).sort();
  for (const p of opts.goWhole === false ? [] : changed) {
    const reason = fullReason(p, cfg);
    if (reason) return { full: true, reason };
  }
  const { tests: reached, reads, any_read } = await reachedTests(git, changed, cfg);
  const unnamed = any_read.filter((t) => !reached.includes(t) && !cfg.always.some((a) => t.startsWith(a)));
  const files = [...reached, ...unnamed, ...cfg.always.filter((a) => !reached.includes(a))];
  const reason = reached.length === 0 && unnamed.length === 0 && !changed.some(inGraph)
    ? `${cfg.always.length} files, no source or test file changed and no test reads a changed file: the always-run list only`
    : `${files.length} files, ${reached.length} reaching the ${changed.length} changed files, plus ${cfg.always.length} always-run${unnamed.length > 0 ? ` and ${unnamed.length} reading a path the scan cannot name` : ""}`;
  reads.sort((a, b) => (a.test < b.test ? -1 : a.test > b.test ? 1 : 0));
  return { full: false, files, reason, changed, ...(reads.length > 0 ? { reads } : {}) };
}

const repoRelative = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && !v.startsWith("/") && !v.includes("\\") && v.split("/").every((seg, i, all) => seg !== "." && seg !== ".." && (seg !== "" || i === all.length - 1));

/**
 * `repo.test_selection` (design §4, test selection): absent → nothing (every check runs whole). Otherwise an object
 * with `hubs`, a list of repo-relative files, `always`, a list of repo-relative files or prefixes (vitest path
 * filters), and optional `full`, the global files whose change runs the whole command (matchesFull; absent:
 * DEFAULT_FULL), and no other key; any other value fails startup naming the key. The selection names vitest test files after
 * `npm test --`, so with a `testCommand` whose first word is not npm (e.g. `./gradlew test`) startup fails too.
 */
export function testSelectionConfig(value: unknown, testCommand?: readonly string[]): { test_selection?: TestSelectionConfig } {
  if (value === undefined) return {};
  if (testCommand !== undefined && testCommand[0] !== "npm") {
    throw new Error(
      `repo.test_selection needs an npm test command (e.g. repo.test_command ["npm", "test"]); repo.test_command is ${JSON.stringify(testCommand)}. ` +
        "Remove repo.test_selection: a non-npm test command runs whole.",
    );
  }
  const example = '{ "hubs": ["src/compose.ts"], "always": ["tests/architecture/", "tests/boundaries.test.ts"] }';
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`repo.test_selection must be an object with hubs and always lists, e.g. ${example}`);
  const { hubs, always, full = DEFAULT_FULL, ...rest } = value as { hubs?: unknown; always?: unknown; full?: unknown };
  const extra = Object.keys(rest);
  if (extra.length > 0) throw new Error(`repo.test_selection has unknown keys ${extra.join(", ")}; valid keys: hubs, always, full`);
  if (!Array.isArray(hubs) || !hubs.every((h) => repoRelative(h) && !h.endsWith("/"))) {
    throw new Error(`repo.test_selection.hubs must be a list of repo-relative files, e.g. ["src/compose.ts"]`);
  }
  if (!Array.isArray(always) || !always.every(repoRelative)) {
    throw new Error(`repo.test_selection.always must be a list of repo-relative files or prefixes ending in /, e.g. ["tests/architecture/"]`);
  }
  if (!Array.isArray(full) || !full.every(repoRelative)) {
    throw new Error(`repo.test_selection.full must be a list of repo-relative files, folders ending in / or * patterns, e.g. ["package.json", "scripts/", "tsconfig*.json"]`);
  }
  return { test_selection: { hubs: [...hubs] as string[], always: [...always] as string[], full: [...full] as string[] } };
}

/** What a run records of its selection: whether it ran whole, the files it ran and why. */
export interface SelectionRecord {
  full: boolean;
  files: string[];
  reason: string;
}

/** A selection as a run records it (`data.test_selection`). */
export const recordOf = (s: TestSelection): SelectionRecord => ({ full: s.full, files: s.full ? [] : s.files, reason: s.reason });
