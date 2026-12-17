// The run-side install cache (design 05-sandbox.md): a run folder's install step (`repo.install_command`) and its
// warm step (any `toolchain.warm_command`, custom or not) first clone the node_modules cached for their key into the
// folder as a real directory (a copy-on-write clone, never a symlink), and skip the command on a hit. The key is the
// lock file's hash, `<state_dir>/run-deps/<hash of package-lock.json>/node_modules`, and for a warm step also the
// warm command's text (`<hash>-<command hash>`), so a changed warm_command misses. A miss, or a clone that fails or
// is not supported (a sandbox that cannot see host paths), runs the command as before; a passing command's
// node_modules (an Electron binary under node_modules/electron/dist included) is then cloned into the cache under a
// temporary name and renamed into place, so a partial or failed install is never an entry. Storing keeps the 3 most recently used entries. `run-deps/` is the run side's
// own folder: the updater's `deps/` cleanup never reaches it. Clone and copy go through `Sandbox.exec`; a failure
// of the cache itself is a warning, never a run failure.

import { randomUUID } from "node:crypto";
import { sha256Hex } from "./hash.js";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "./log.js";
import type { Sandbox, SandboxHandle } from "./sandbox.js";

/** Entries kept in `run-deps/` after a new one is stored: the most recently used. */
export const RUN_DEPS_KEEP = 3;
const MODULES = "node_modules";
const TMP = ".tmp-";
/** A temporary folder this old is a leftover of a store that died partway, and prune removes it. */
export const TMP_GRACE_MS = 24 * 60 * 60 * 1000;

/** A copy-on-write clone of a folder: `cp -c -R` on macOS (APFS), `cp --reflink=auto -R` elsewhere (Linux). */
export function cloneArgv(platform: NodeJS.Platform, from: string, to: string): string[] {
  return platform === "darwin" ? ["cp", "-c", "-R", "--", from, to] : ["cp", "--reflink=auto", "-R", "--", from, to];
}

/** What the cache needs of a worker's deps: its own narrow shape, so shared/ imports nothing above it. */
export interface CacheDeps {
  install_cache?: string;
  sandbox: Pick<Sandbox, "exec">;
  toolEnv: Readonly<Record<string, string>>;
  log: Logger;
  clock: { now(): Date };
}

/**
 * The cache entry's name: the lock file's hash, then, for a `command` (the warm step's), a hash of its argv, so two
 * commands that leave different node_modules never share an entry.
 */
export function cacheKey(lock: string, command?: readonly string[]): string {
  const hash = sha256Hex(lock, 16);
  return command ? `${hash}-${sha256Hex(JSON.stringify(command), 8)}` : hash;
}

/**
 * The install or warm step in `handle`'s run folder through the cache: null when the cached node_modules was cloned
 * in (`install()` did not run; logged as `install cache: hit`), else `install()`'s result, whose node_modules is
 * stored when it did not fail. `command` joins the key (the warm step passes its warm_command). No cache dir
 * (`install_cache` unset) or no package-lock.json: `install()` as before.
 */
export async function cachedInstall<R extends { failed: unknown }>(
  w: { d: CacheDeps },
  handle: SandboxHandle,
  install: () => Promise<R>,
  command?: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<R | null> {
  const root = w.d.install_cache;
  const exec = (argv: string[]) => w.d.sandbox.exec(handle, argv, { env: w.d.toolEnv });
  const lock = root ? await exec(["cat", "--", "package-lock.json"]).catch(() => null) : null;
  if (!root || !lock || lock.exit_code !== 0) return install();
  const hash = cacheKey(lock.stdout, command);
  const entry = join(root, hash);
  const hit = existsSync(join(entry, MODULES));
  if (hit) {
    const cloned = await exec(["rm", "-rf", "--", MODULES])
      .then((r) => (r.exit_code === 0 ? exec(cloneArgv(platform, join(entry, MODULES), MODULES)) : r))
      .catch(() => null);
    if (cloned?.exit_code === 0) {
      await exec(["touch", "--", entry]).catch(() => null); // most recently used, for pruning
      w.d.log.info("install cache: hit", { lock_hash: hash });
      return null;
    }
    w.d.log.warn("install cache: clone failed; running the install command", { lock_hash: hash, error: cloned?.stderr.trim() ?? "could not run" });
    await exec(["rm", "-rf", "--", MODULES]).catch(() => null);
  }
  const r = await install();
  if (r.failed || hit) return r;
  await store(w.d, exec, platform, root, hash).catch((err: unknown) => {
    w.d.log.warn("install cache: storing failed", { lock_hash: hash, error: err instanceof Error ? err.message : String(err) });
  });
  return r;
}

/** The run folder's node_modules into `<root>/<hash>`: cloned into a temporary folder, then renamed into place; then pruned. */
async function store(d: CacheDeps, exec: (argv: string[]) => Promise<{ exit_code: number | null; stderr: string }>, platform: NodeJS.Platform, root: string, hash: string): Promise<void> {
  const tmp = join(root, `${TMP}${hash}-${randomUUID()}`);
  await mkdir(tmp, { recursive: true });
  try {
    const cp = await exec(cloneArgv(platform, MODULES, join(tmp, MODULES)));
    if (cp.exit_code !== 0 || !existsSync(join(tmp, MODULES))) throw new Error(`clone into the cache: ${cp.stderr.trim() || "no node_modules copied"}`);
    // Two runs that missed at once: the first rename wins, the other's copy is dropped.
    if (!existsSync(join(root, hash))) await rename(tmp, join(root, hash)).catch(() => undefined);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  d.log.info("install cache: stored", { lock_hash: hash });
  await prune(root, d.clock.now().getTime());
}

/**
 * Removes every entry beyond the RUN_DEPS_KEEP most recently used (by folder mtime), and every temporary folder whose
 * mtime is TMP_GRACE_MS or more before `now` (ms, from the Clock). Removal is idempotent: a folder already gone is fine.
 */
export async function prune(root: string, now: number, keep = RUN_DEPS_KEEP): Promise<void> {
  const all = await readdir(root);
  for (const n of all.filter((n) => n.startsWith(TMP))) {
    const t = (await stat(join(root, n)).catch(() => null))?.mtimeMs;
    if (t !== undefined && now - t >= TMP_GRACE_MS) await rm(join(root, n), { recursive: true, force: true });
  }
  const names = all.filter((n) => !n.startsWith(TMP));
  const dated = await Promise.all(names.map(async (n) => ({ n, t: (await stat(join(root, n)).catch(() => null))?.mtimeMs ?? 0 })));
  dated.sort((a, b) => b.t - a.t);
  for (const { n } of dated.slice(keep)) await rm(join(root, n), { recursive: true, force: true });
}
