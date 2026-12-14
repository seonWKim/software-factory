// The built-in factory context (design 08-contexts): the factory's own repository, read-only, at `origin/<base>`
// (refs/heads/<base> when the clone has no origin/<base>, a local-only install), never the working tree. Its reads
// go through git in the factory repo (factoryGit): `ls-tree` lists the commit's tree, `cat-file` reads a blob. A
// denied path (the config's deny_paths, or a `.env` / `.env.*` file other than `.env.example`) is never listed and
// its realpath answers null, as a path missing at the commit does, so context_search and context_read never see it.
// A symlink or a submodule is `other` and its realpath answers null: nothing outside the commit's own files is read.

import type { ContextReader } from "../../core/contexts.js";
import type { ContextEntry } from "../../shared/config-types.js";
import type { ExecResult } from "../../shared/sandbox.js";
import { ENV_EXAMPLE, guardPolicy } from "../../shared/tools/policy.js";
import { basename, isUnder, normalize, relativeTo } from "../../shared/tools/paths.js";
import { factoryGit } from "./trusted-git.js";

/** The built-in context's name; contexts_enabled `{ "factory": false }` switches it off. */
export const FACTORY_CONTEXT = "factory";

/** Git in the factory repo; factoryGit in production, a recorder in a test. */
export type FactoryGit = (repo: string, args: string[]) => Promise<ExecResult>;

/** The built-in factory context's entry over the repo at `repo` (absolute), on unless contexts_enabled switches it off. */
export const factoryRepoContext = (repo: string): ContextEntry => ({ name: FACTORY_CONTEXT, path: normalize(repo), enabled: true });

/** The refs the factory context reads, in order: the remote's base branch, then the local one. */
const factoryRefs =(base: string): string[] => [`origin/${base}`, `refs/heads/${base}`];

/** One entry of the commit's tree, by its path in the repo. */
interface TreeEntry { type: "dir" | "file" | "other"; oid: string }

/** `.env` and `.env.*` other than `.env.example`, in any folder of the path. */
const isEnv = (rel: string): boolean => rel.split("/").some((s) => s === ".env" || (s.startsWith(".env.") && s !== ENV_EXAMPLE));

/** The tree of `ls-tree -r -t -z --full-tree`: each path's type and object; a symlink (120000) or submodule is `other`. */
function treeOf(stdout: string): Map<string, TreeEntry> {
  const tree = new Map<string, TreeEntry>();
  for (const rec of stdout.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode, kind, oid] = rec.slice(0, tab).split(" ");
    const type = kind === "tree" ? "dir" : kind === "blob" && mode !== "120000" ? "file" : "other";
    tree.set(rec.slice(tab + 1), { type, oid: oid ?? "" });
  }
  return tree;
}

/**
 * The factory context's ContextReader over `repo` at the first of factoryRefs(base) that names a commit. Every call
 * resolves the ref again, so a fetch is seen at the next read; the tree is cached per commit. Paths are absolute
 * and under `repo`; a path outside it answers nothing.
 */
export function factoryRepoReader(opts: { repo: string; deny_paths: readonly string[]; base?: string; git?: FactoryGit }): ContextReader {
  const repo = normalize(opts.repo), git = opts.git ?? factoryGit, refs = factoryRefs(opts.base ?? "main");
  const denies = guardPolicy({ workdir: repo, deny_paths: opts.deny_paths, writable_paths: [], env_allowlist: {} }).deny_paths;
  // A denied name is denied in any case and Unicode form, as it is on the owner's disk.
  const fold = (p: string): string => p.normalize("NFKC").toLowerCase();
  const denied = (rel: string): boolean => isEnv(rel) || denies.some((d) => isUnder(fold(normalize(`${repo}/${rel}`)), fold(d)));
  let cached: { sha: string; tree: Map<string, TreeEntry> } | null = null;

  const commit = async (): Promise<string | null> => {
    for (const ref of refs) {
      const r = await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
      if (r.exit_code === 0 && r.stdout.trim() !== "") return r.stdout.trim();
    }
    return null;
  };
  const tree = async (): Promise<Map<string, TreeEntry>> => {
    const sha = await commit();
    if (sha === null) return new Map();
    if (cached?.sha !== sha) {
      const r = await git(repo, ["ls-tree", "-r", "-t", "-z", "--full-tree", sha]);
      if (r.exit_code !== 0) throw new Error(`git ls-tree failed: ${r.stderr.trim().slice(0, 300)}`);
      cached = { sha, tree: treeOf(r.stdout) };
    }
    return cached.tree;
  };
  /** `p`'s path in the repo ("" for the repo itself), or null when it is outside the repo or denied. */
  const relOf = (p: string): string | null => {
    const n = normalize(p);
    if (!isUnder(n, repo)) return null;
    const rel = relativeTo(n, repo);
    return rel !== "" && denied(rel) ? null : rel;
  };

  return {
    async list(dir) {
      const rel = relOf(dir);
      if (rel === null) return [];
      const t = await tree();
      const prefix = rel === "" ? "" : `${rel}/`;
      const out: { name: string; type: "file" | "dir" | "other" }[] = [];
      for (const [path, e] of t) {
        if (!path.startsWith(prefix) || path.slice(prefix.length).includes("/") || denied(path)) continue;
        out.push({ name: path.slice(prefix.length), type: e.type });
      }
      return out;
    },
    async read(file) {
      const rel = relOf(file);
      const e = rel === null || rel === "" ? undefined : (await tree()).get(rel);
      if (e?.type !== "file") throw new Error(`No file ${basename(file)} in the factory repo`);
      const r = await git(repo, ["cat-file", "blob", e.oid]);
      if (r.exit_code !== 0) throw new Error(`git cat-file failed: ${r.stderr.trim().slice(0, 300)}`);
      return r.stdout;
    },
    async realpath(p) {
      const rel = relOf(p);
      if (rel === null) return null;
      if (rel === "") return repo;
      const e = (await tree()).get(rel);
      return e === undefined || e.type === "other" ? null : normalize(p);
    },
  };
}

/** One ContextReader: paths under `repo` go to `factory` (the git reader), every other path to `other` (the owner's folders). */
function routedReader(repo: string, factory: ContextReader, other: ContextReader): ContextReader {
  const root = normalize(repo);
  const pick = (p: string): ContextReader => (isUnder(normalize(p), root) ? factory : other);
  return { list: (d) => pick(d).list(d), read: (f) => pick(f).read(f), realpath: (p) => pick(p).realpath(p) };
}

/** The built-in factory context and the one reader the chat's context tools read with: the repo's paths through git, `other`'s through it. */
export function factoryContextParts(o: { repo: string; deny_paths: readonly string[]; base: string; other: ContextReader }): { builtin: ContextEntry; reader: ContextReader } {
  return { builtin: factoryRepoContext(o.repo), reader: routedReader(o.repo, factoryRepoReader(o), o.other) };
}
