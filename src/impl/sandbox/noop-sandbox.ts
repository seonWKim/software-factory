import { randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BasePullResult, BaseSyncResult, BaseSyncSpec, LocalMergeResult, LocalMergeSpec, LocalRevertResult, LocalRevertSpec } from "../../shared/local-merge-sandbox.js";
import {
  BaseBehindOrigin, type ChangedFile, type ChangesRead, type ChangesSpec, type ExecOptions, type ExecResult, type FolderEnd, type NewBranchCommit, type NewBranchResult, type ReconcileSpec, type ReconcileStart, type Sandbox, type SandboxHandle, type SandboxSpec,
} from "../../shared/sandbox.js";
import { LEASES_DIR, releaseLease, takeLease } from "../../shared/folder-lease.js";
import { baseEnv, type RunProcessOptions, runProcess } from "../process/run-process.js";

/** Runs one process; `runProcess` unless a test injects a fake. */
export type ProcessRunner = (cmd: readonly string[], opts: RunProcessOptions) => Promise<ExecResult>;
/** Waits `ms` before a retry; a real timer unless a test injects one. */
export type Wait = (ms: number) => Promise<void>;

/** Name of the empty hooks folder under the worktrees dir: beside the run folders, never inside one. */
export const EMPTY_HOOKS_DIR = ".empty-hooks";

/** What `create` reads from the factory repo before it touches a run folder: `common` is its git dir; `url` origin's, null when local. */
export interface TrustedInputs { readonly hooks: string; readonly common: string; readonly base_sha: string; readonly url: string | null }
/** The ids `create` makes; `reattach` takes no other, so a stored id can never name a path outside the worktrees dir. */
const SANDBOX_ID = /^sbx_[0-9a-f]{8}$/;
/** Git's messages when another fetch in the same checkout holds or moved a ref this one is updating. */
const REF_LOCK = /incorrect old value|cannot lock ref|unable to update local ref/;
/** Retries after the first attempt of a fetch that lost a ref-lock race. */
const REF_LOCK_RETRIES = 3;
/** A branch name fetchBranch takes: a plain ref path, never an option or a refspec. */
const SAFE_BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
/** A file path the branch commit takes: relative, plain segments, never an option, `..` or a `.git` folder. */
const SAFE_PATH = /^(?!.*(?:^|\/)\.\.?(?:\/|$))(?!.*(?:^|\/)\.git(?:\/|$))[A-Za-z0-9_.][A-Za-z0-9._/-]*$/;
const RETRY_BASE_MS = 200;
const realWait: Wait = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * The tail of each factory checkout's fetch chain, by repo path. Process-wide, so every sandbox instance on this
 * host shares it; it only orders fetches and holds nothing another replica would need.
 */
const fetchChains = new Map<string, Promise<unknown>>();

/**
 * One clone of the factory repo per run, on the host. No isolation: the agent has the host user's access, so
 * the harness-level guards (G3 via Claude Code's OS sandbox, G4) carry the weight (design §5).
 *
 * Writes (design §5 Sandbox): an agent may write only under the run folder, the run's `writable_paths` and its
 * runner's temp folder, never the owner's live checkout, though run folders sit inside it. This class adds no
 * OS rule for that: the runner enforces it (Claude Code: `Edit(...)` allow rules for native Write and Edit, and
 * its OS sandbox's write list for Bash; other runners: the shared tools' guard policy), and the worker reports
 * any file that still appears in the live checkout during an agent step.
 *
 * The clone has its own git folder inside the run folder, so nothing the agent does to its index, HEAD, refs,
 * config or hooks reaches the owner's checkout or its `.git` (architecture §5). Objects are borrowed from the
 * factory repo through an alternates link, not copied. The clone's `core.hooksPath` is an empty, read-only
 * folder beside the run folders, so a hook file the agent plants in the clone's `.git/hooks` never runs.
 * `base_sha` is the factory repo's `origin/<base>`, resolved before any agent runs.
 *
 * `local` (no GitHub plugin selected; design 05-sources, Local startup): nothing fetches origin. The trusted base
 * is the factory repo's local `refs/heads/<base>`, and the clone's `refs/remotes/origin/*` are the factory repo's
 * local branches, so `origin/<base>` and `origin/<branch>` in a run folder name the local base and factory branches.
 */
export class NoOpSandbox implements Sandbox {
  constructor(
    protected readonly worktreesDir: string,
    private readonly run: ProcessRunner = runProcess,
    private readonly wait: Wait = realWait,
    protected readonly opts: { local?: boolean } = {},
  ) {}

  /** The factory repo's trusted base ref: `origin/<base>`, or the local branch when nothing fetches origin. */
  private baseRef(base: string): string {
    return this.opts.local ? `refs/heads/${base}` : `origin/${base}`;
  }

  async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const id = `sbx_${randomUUID().slice(0, 8)}`;
    const workdir = join(this.worktreesDir, id);
    const trusted = await this.trusted(spec);
    // The owner lease (design 05-sandbox-pool.md): lets the cleanup tell a folder whose process died before destroy.
    await takeLease(this.ownerLease(id), { id, pid: process.pid });
    try {
      await this.populate(workdir, spec, trusted);
    } catch (err) {
      await rm(workdir, { recursive: true, force: true });
      await releaseLease(this.ownerLease(id), id);
      throw err;
    }
    return { id, workdir, base_sha: trusted.base_sha };
  }

  /** A run folder's inputs from the factory repo, never from a folder an agent wrote. All of origin/* is fetched first, so an existing factory/<id> branch can be resumed; local: no fetch, but a local base moved back behind refs/remotes/origin/<base> throws BaseBehindOrigin (a diverged base is a reconcile start, design 05-sources). */
  protected async trusted(spec: SandboxSpec): Promise<TrustedInputs> {
    const hooks = await this.emptyHooks(); // makes the worktrees dir too
    if (!this.opts.local) await this.fetch(spec.repo, ["fetch", "--quiet", "--prune", "origin"]);
    const common = (await this.git(spec.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
    const base_sha = (await this.git(spec.repo, ["rev-parse", "--verify", "--end-of-options", `${this.baseRef(spec.base_ref)}^{commit}`])).stdout.trim();
    const tracking = this.opts.local ? await this.git(spec.repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/remotes/origin/${spec.base_ref}^{commit}`], false) : null;
    if (tracking?.exit_code === 0 && !(await this.isAncestor(spec.repo, tracking.stdout.trim(), base_sha)) && (await this.isAncestor(spec.repo, base_sha, tracking.stdout.trim()))) throw new BaseBehindOrigin(spec.base_ref);
    return { hooks, common, base_sha, url: (this.opts.local ? "" : (await this.git(spec.repo, ["remote", "get-url", "origin"], false)).stdout.trim()) || null };
  }

  /** Makes `workdir` the run's clone (a new git folder unless a pool slot keeps its scrubbed one), checked out with `--force` so only differing files are written. */
  protected async populate(workdir: string, spec: SandboxSpec, t: TrustedInputs): Promise<void> {
    if (!(await stat(join(workdir, ".git")).catch(() => null))?.isDirectory()) await this.git(this.worktreesDir, ["init", "--quiet", "--template=", workdir]); // --template=: no sample hooks
    await mkdir(join(workdir, ".git", "objects", "info"), { recursive: true });
    await writeFile(join(workdir, ".git", "objects", "info", "alternates"), `${join(t.common, "objects")}\n`);
    await this.git(workdir, ["config", "core.hooksPath", t.hooks]);
    // `origin` is for the agent's own reading; the broker pushes to the factory repo's remote (design §5).
    if (t.url) await this.git(workdir, ["remote", "add", "origin", t.url]);
    // Remote-tracking refs as the factory repo has them (local: its branches); objects come through alternates.
    const refs = this.opts.local ? ["+refs/heads/*:refs/remotes/origin/*"] : ["+refs/remotes/origin/*:refs/remotes/origin/*", "^refs/remotes/origin/HEAD"];
    await this.git(workdir, ["fetch", "--quiet", "--no-tags", spec.repo, ...refs]);
    if (spec.branch === null) {
      await this.git(workdir, ["checkout", "--quiet", "--force", "--detach", t.base_sha]);
    } else {
      const remote = await this.git(workdir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${spec.branch}`], false);
      const start = remote.exit_code === 0 ? `origin/${spec.branch}` : `origin/${spec.base_ref}`;
      await this.git(workdir, ["checkout", "--quiet", "--force", "-B", spec.branch, start]);
    }
  }

  /** The owner lease of run folder `id`: `<worktrees_dir>/.leases/<id>`, beside the folders. */
  protected ownerLease(id: string): string { return join(this.worktreesDir, LEASES_DIR, id); }

  exec(handle: SandboxHandle, cmd: readonly string[], opts: ExecOptions): Promise<ExecResult> {
    return runProcess(cmd, {
      cwd: opts.cwd ? join(handle.workdir, opts.cwd) : handle.workdir,
      env: opts.env,
      ...(opts.stdin !== undefined && { stdin: opts.stdin }),
      ...(opts.timeout_ms !== undefined && { timeout_ms: opts.timeout_ms }),
      ...(opts.signal !== undefined && { signal: opts.signal }),
      ...(opts.onStdout !== undefined && { onStdout: opts.onStdout }),
    });
  }

  async copyIn(handle: SandboxHandle, hostPath: string, sandboxPath: string): Promise<void> {
    await cp(hostPath, join(handle.workdir, sandboxPath), { recursive: true });
  }

  async copyOut(handle: SandboxHandle, sandboxPath: string, hostPath: string): Promise<void> {
    await cp(join(handle.workdir, sandboxPath), hostPath, { recursive: true });
  }

  /** A paused run's folder on this host (design §5 Pause): only an id `create` made, whose clone is still there; anything else is null. */
  async reattach(id: string): Promise<SandboxHandle | null> {
    if (!SANDBOX_ID.test(id)) return null;
    const workdir = join(this.worktreesDir, id);
    const git = await stat(join(workdir, ".git")).catch(() => null);
    return git?.isDirectory() ? { id, workdir } : null;
  }

  /** The clone is self-contained: removing its folder, then its owner lease, is the whole teardown; nothing is kept, so `end` does not matter. */
  async destroy(handle: SandboxHandle, _end?: FolderEnd): Promise<void> {
    await rm(handle.workdir, { recursive: true, force: true });
    await releaseLease(this.ownerLease(handle.id), handle.id);
  }

  /** The empty hooks folder every clone's core.hooksPath names: read-only; a file in it is a planted hook, so creation refuses. */
  private async emptyHooks(): Promise<string> {
    const dir = join(this.worktreesDir, EMPTY_HOOKS_DIR);
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o555);
    const entries = await readdir(dir);
    if (entries.length > 0) throw new Error(`hooks folder ${dir} is not empty: ${entries.join(", ")}`);
    return dir;
  }

  /** Fetches only the base branch, so it touches no other ref in the shared checkout. Local: no fetch, the local base. */
  async updateBase(spec: Pick<SandboxSpec, "repo" | "base_ref">): Promise<string> {
    const ref = `refs/heads/${spec.base_ref}`;
    if (this.opts.local) return (await this.git(spec.repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).stdout.trim();
    return this.fetchRemoteBase(spec.repo, spec.base_ref);
  }

  /** Fetches only origin's `base` into `refs/remotes/origin/<base>` and returns its commit. */
  private fetchRemoteBase(repo: string, base: string): Promise<string> {
    return this.serialized(repo, async () => {
      await this.fetchWithRetry(repo, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`]);
      return (await this.git(repo, ["rev-parse", "--verify", "--end-of-options", `refs/remotes/origin/${base}^{commit}`])).stdout.trim();
    });
  }

  /** Fetches only `branch` (a factory PR branch), like updateBase; null when origin has no such branch. Local: the local branch. */
  async fetchBranch(spec: { repo: string; branch: string }): Promise<string | null> {
    if (!SAFE_BRANCH.test(spec.branch) || spec.branch.includes("..")) throw new Error(`refusing to fetch branch ${JSON.stringify(spec.branch)}`);
    if (this.opts.local) return this.localCommit(spec.repo, spec.branch);
    return this.serialized(spec.repo, async () => {
      const args = ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${spec.branch}:refs/remotes/origin/${spec.branch}`];
      const first = await this.git(spec.repo, args, false);
      if (first.exit_code !== 0) {
        if (/couldn't find remote ref/i.test(first.stderr)) return null;
        await this.fetchWithRetry(spec.repo, args);
      }
      return (await this.git(spec.repo, ["rev-parse", "--verify", "--end-of-options", `refs/remotes/origin/${spec.branch}^{commit}`])).stdout.trim();
    });
  }

  /** `git merge-tree --write-tree`: writes only objects, never HEAD, the index, the tree or a ref. Exit 0 is clean, 1 is conflicts (paths follow the tree id). */
  async mergeCheck(spec: { repo: string; head_sha: string; base_sha: string }): Promise<{ mergeable: boolean; conflicts: string[] }> {
    for (const sha of [spec.head_sha, spec.base_sha]) {
      if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`not a commit sha: ${JSON.stringify(sha)}`);
    }
    const r = await this.mergeTree(spec.repo, spec.base_sha, spec.head_sha);
    return { mergeable: r.conflicts.length === 0, conflicts: r.conflicts };
  }

  /**
   * The local merge (design 05-sources, Local items): `branch` into the local `base_ref` of the factory repo. merge-tree
   * writes the merged tree and commit-tree the merge commit, both only objects; `checks` then run on that commit in a
   * temporary detached worktree (hooks off), removed afterwards; a failing one moves nothing. Only then the base moves,
   * conditionally on the base that was merged (another merge in between is refused, nothing lost), through
   * `moveBase`, which keeps any checkout of the base consistent. No push here, no hook.
   */
  async mergeLocal(spec: LocalMergeSpec): Promise<LocalMergeResult> {
    for (const b of [spec.base_ref, spec.branch]) {
      if (!SAFE_BRANCH.test(b) || b.includes("..")) throw new Error(`refusing to merge branch ${JSON.stringify(b)}`);
    }
    const base = await this.localCommit(spec.repo, spec.base_ref);
    if (base === null) return { merged: false, refused: `the factory repo has no local branch \`${spec.base_ref}\`` };
    const head = await this.localCommit(spec.repo, spec.branch);
    if (head === null) return { merged: false, refused: `the factory repo has no local branch \`${spec.branch}\`` };
    if (await this.isAncestor(spec.repo, head, base)) return { merged: true, sha: base, already: true, not_updated: [] };
    if (spec.expected_base !== undefined && base !== spec.expected_base) return { merged: false, base_moved: base };
    if (spec.expected_head !== undefined && head !== spec.expected_head) return { merged: false, head_moved: head };
    const tree = await this.mergeTree(spec.repo, base, head);
    if (tree.conflicts.length > 0) return { merged: false, conflicts: tree.conflicts };
    const sha = await this.commitMerge(spec.repo, tree.tree, [base, head], spec.message, spec.identity);
    const failed = await this.checkMerge(spec, sha);
    if (failed) return { merged: false, refused: failed };
    const moved = await this.moveBase(spec.repo, spec.base_ref, base, sha, spec.message);
    // The base moved during the merge (a commit on it, another merge): nothing moved, and the caller checks again.
    if (!moved) return { merged: false, base_moved: (await this.localCommit(spec.repo, spec.base_ref)) ?? base };
    return { merged: true, sha, already: false, not_updated: moved.not_updated };
  }

  /** The commit of the local branch `branch` (null: none), with or without `local` (design §5 Merge conflict). No fetch. */
  async localBranch(spec: { repo: string; branch: string }): Promise<string | null> {
    if (!SAFE_BRANCH.test(spec.branch) || spec.branch.includes("..")) throw new Error(`refusing to read branch ${JSON.stringify(spec.branch)}`);
    return this.localCommit(spec.repo, spec.branch);
  }

  /**
   * `git diff --name-only` from `from` (absent: `to`'s first parent) to `to`, objects only, no renames or textconv; null
   * when a commit is missing. `since_fork`: the three-dot form, what `to` changed since it left `from`.
   */
  async localChangedFiles(spec: { repo: string; to: string; from?: string; since_fork?: boolean }): Promise<string[] | null> {
    for (const sha of [spec.to, spec.from]) if (sha !== undefined && !/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`not a commit sha: ${JSON.stringify(sha)}`);
    const from = spec.from ?? `${spec.to}^1`;
    const range = spec.since_fork && spec.from !== undefined ? [`${from}...${spec.to}`] : [from, spec.to];
    const r = await this.git(spec.repo, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--end-of-options", ...range, "--"], false);
    return r.exit_code === 0 ? r.stdout.split("\0").filter((p) => p !== "").sort() : null;
  }

  /** The text of `path` in the local branch `ref`, from objects only; null when the branch or the file is missing. */
  async readLocalFile(spec: { repo: string; ref: string; path: string }): Promise<{ commit: string; text: string } | null> {
    safeRef(spec.ref);
    safePath(spec.path);
    const commit = await this.localCommit(spec.repo, spec.ref);
    if (commit === null) return null;
    const r = await this.git(spec.repo, ["cat-file", "blob", `${commit}:${spec.path}`], false);
    return r.exit_code === 0 ? { commit, text: r.stdout } : null;
  }

  /** The file paths under the folder `path` in the local branch `ref`, from objects only; null when the branch is missing. */
  async listLocalFiles(spec: { repo: string; ref: string; path: string }): Promise<string[] | null> {
    safeRef(spec.ref);
    safePath(spec.path);
    const commit = await this.localCommit(spec.repo, spec.ref);
    if (commit === null) return null;
    const out = (await this.git(spec.repo, ["ls-tree", "-r", "--name-only", "-z", "--full-tree", commit, "--", spec.path])).stdout;
    return out.split("\0").filter((p) => p !== "");
  }

  /** The files under `path` in the local branch `ref` that hold `name` as a whole word (`git grep` on objects); the caller reads their import statements. */
  async grepLocalFiles(spec: { repo: string; ref: string; path: string; name: string }): Promise<string[] | null> {
    safeRef(spec.ref);
    safePath(spec.path);
    const commit = await this.localCommit(spec.repo, spec.ref);
    if (commit === null) return null;
    const r = await this.git(spec.repo, ["grep", "-l", "-z", "-w", "-F", "--no-textconv", "-e", spec.name, commit, "--", spec.path], false);
    return r.stdout.split("\0").filter((p) => p !== "").map((e) => e.slice(commit.length + 1)).sort();
  }

  /**
   * A read-only git function over the tree of the local branch `ref`, from objects only: `ls-files` lists the tree
   * (`ls-tree`) and `grep` searches it (`git grep <commit>`, the commit prefix cut from the paths); any other verb throws.
   */
  async localTreeGit(spec: { repo: string; ref: string }): Promise<{ commit: string; git: (args: string[]) => Promise<string> } | null> {
    safeRef(spec.ref);
    const commit = await this.localCommit(spec.repo, spec.ref);
    if (commit === null) return null;
    const git = async (args: string[]): Promise<string> => {
      if (args[0] === "ls-files") return (await this.git(spec.repo, ["ls-tree", "-r", "--name-only", "-z", "--full-tree", commit])).stdout;
      const dash = args.indexOf("--");
      if (args[0] !== "grep" || dash === -1) throw new Error(`the tree read allows only ls-files and grep: ${JSON.stringify(args[0])}`);
      if (args.slice(1, dash).some((a) => a.startsWith("-") && !/^-[zIEl]$/.test(a))) throw new Error("the tree read allows only the grep flags -z -I -E -l");
      const r = await this.git(spec.repo, ["grep", "--no-textconv", ...args.slice(1, dash), commit, ...args.slice(dash)], false);
      if (r.exit_code !== 0) throw gitError(["grep"], r);
      return r.stdout.split(`${commit}:`).join("");
    };
    return { commit, git };
  }

  /**
   * The trusted base (no fetch) and, given a head, `git diff --numstat <base>...<head>` and one file's patch: reads of
   * objects only. No rename detection, external diff or textconv, so a repo's own config runs nothing here.
   */
  async readChanges(spec: ChangesSpec): Promise<ChangesRead> {
    safeRef(spec.base_ref);
    const ref = await this.git(spec.repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${this.baseRef(spec.base_ref)}^{commit}`], false);
    if (ref.exit_code !== 0) return { base: null, files: [], patch: null };
    const sha = ref.stdout.trim();
    const time = Number((await this.git(spec.repo, ["log", "-1", "--format=%ct", sha])).stdout.trim());
    const base = { sha, committed_at: new Date(time * 1000).toISOString() };
    if (spec.head_sha === undefined) return { base, files: [], patch: null };
    if (!/^[0-9a-f]{40,64}$/.test(spec.head_sha)) throw new Error(`not a commit sha: ${JSON.stringify(spec.head_sha)}`);
    const range = `${sha}...${spec.head_sha}`;
    const diff = ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
    const files: ChangedFile[] = [];
    for (const entry of (await this.git(spec.repo, [...diff, "--numstat", "-z", range])).stdout.split("\0")) {
      const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(entry);
      if (m) files.push({ path: m[3]!, added: m[1] === "-" ? null : Number(m[1]), removed: m[2] === "-" ? null : Number(m[2]) });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (spec.path === undefined) return { base, files, patch: null };
    // A literal pathspec: the path is a file name, never a glob or magic.
    const text = (await this.git(spec.repo, [...diff, range, "--", `:(literal)${spec.path}`])).stdout;
    const bytes = Buffer.from(text, "utf8");
    const max = spec.max_bytes ?? Infinity;
    const patch = bytes.length > max ? { text: bytes.subarray(0, max).toString("utf8"), truncated: true } : { text, truncated: false };
    return { base, files, patch };
  }

  /**
   * One commit on a new local branch (design 08-settings, the file-only key writer): the blob, a tree built in a
   * temporary index file under the worktrees dir (never the repo's own index), the commit (only objects), then
   * `refs/heads/<branch>` created by `update-ref` with an empty old value, which fails when the branch exists.
   */
  async commitNewBranch(spec: NewBranchCommit): Promise<NewBranchResult> {
    safeRef(spec.base_ref);
    safeRef(spec.branch);
    safePath(spec.path);
    if ((await this.localCommit(spec.repo, spec.branch)) !== null) return { created: false, reason: "exists" };
    if ((await this.localCommit(spec.repo, spec.base_ref)) !== spec.parent) return { created: false, reason: "base_moved" };
    const blob = (await this.git(spec.repo, ["hash-object", "-w", "--stdin"], true, {}, spec.content)).stdout.trim();
    const listed = (await this.git(spec.repo, ["ls-tree", spec.parent, "--", spec.path])).stdout.trim();
    const mode = /^(100644|100755) blob /.exec(listed)?.[1] ?? "100644";
    await mkdir(this.worktreesDir, { recursive: true });
    const dir = await mkdtemp(join(this.worktreesDir, ".index-"));
    let tree: string;
    try {
      const index = { GIT_INDEX_FILE: join(dir, "index") };
      await this.git(spec.repo, ["read-tree", spec.parent], true, index);
      await this.git(spec.repo, ["update-index", "--add", "--cacheinfo", `${mode},${blob},${spec.path}`], true, index);
      tree = (await this.git(spec.repo, ["write-tree"], true, index)).stdout.trim();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const sha = await this.commitMerge(spec.repo, tree, [spec.parent], spec.message, spec.identity);
    const made = await this.git(spec.repo, ["update-ref", "-m", spec.message.split("\n")[0]!, `refs/heads/${spec.branch}`, sha, ""], false);
    return made.exit_code === 0 ? { created: true, sha } : { created: false, reason: "exists" };
  }

  /** The conflicting paths of `branch` merged into the local `base_ref`, from merge-tree (objects only); null: a branch is missing. */
  async localConflicts(spec: { repo: string; base_ref: string; branch: string }): Promise<string[] | null> {
    for (const b of [spec.base_ref, spec.branch]) {
      if (!SAFE_BRANCH.test(b) || b.includes("..")) throw new Error(`refusing to check branch ${JSON.stringify(b)}`);
    }
    const base = await this.localCommit(spec.repo, spec.base_ref);
    const head = await this.localCommit(spec.repo, spec.branch);
    if (base === null || head === null) return null;
    return (await this.mergeTree(spec.repo, base, head)).conflicts;
  }

  /**
   * Before a base push (design 05-sources, Local items): fetches only origin's base. The remote containing
   * `merge_sha` leaves nothing to push; a remote base that is an ancestor of the local one is pushed as it is; one
   * that moved past it is merged into the local base first (objects only, then `moveBase`), or, when it does not
   * merge cleanly, nothing moves and the conflicting paths are returned. No check runs on that merge: both sides
   * were checked where they were made. Throws on a failed fetch or a base that moved under it.
   */
  async syncBase(spec: BaseSyncSpec): Promise<BaseSyncResult> {
    if (!SAFE_BRANCH.test(spec.base_ref) || spec.base_ref.includes("..")) throw new Error(`refusing to push branch ${JSON.stringify(spec.base_ref)}`);
    if (!/^[0-9a-f]{40,64}$/.test(spec.merge_sha)) throw new Error(`not a commit sha: ${JSON.stringify(spec.merge_sha)}`);
    const remote = await this.fetchRemoteBase(spec.repo, spec.base_ref);
    const local = await this.localCommit(spec.repo, spec.base_ref);
    if (local === null) throw new Error(`the factory repo has no local branch \`${spec.base_ref}\``);
    if (await this.isAncestor(spec.repo, spec.merge_sha, remote)) return { synced: true, local, remote, contains: true, not_updated: [] };
    if (await this.isAncestor(spec.repo, remote, local)) return { synced: true, local, remote, contains: false, not_updated: [] };
    const tree = await this.mergeTree(spec.repo, local, remote);
    if (tree.conflicts.length > 0) return { synced: false, conflicts: tree.conflicts, remote };
    const sha = await this.commitMerge(spec.repo, tree.tree, [local, remote], spec.message, spec.identity);
    const moved = await this.moveBase(spec.repo, spec.base_ref, local, sha, spec.message);
    if (!moved) throw new Error(`\`${spec.base_ref}\` moved while the remote base was merged into it`);
    return { synced: true, local: sha, remote, contains: false, not_updated: moved.not_updated };
  }

  /**
   * After a merge made on the forge (design 05-github-sync, base pull): fetches only origin's base and fast-forwards the
   * local base to it (`moveBase`, conditionally on the local base read) when the local base is its ancestor. A local
   * base that contains origin's, or has its own commits besides (a local merge whose push is pending), moves nothing.
   * Throws on a failed fetch or a base that moved under it.
   */
  async pullBase(spec: { repo: string; base_ref: string }): Promise<BasePullResult> {
    safeRef(spec.base_ref);
    const remote = await this.fetchRemoteBase(spec.repo, spec.base_ref);
    const local = await this.localCommit(spec.repo, spec.base_ref);
    if (local === null) throw new Error(`the factory repo has no local branch \`${spec.base_ref}\``);
    if (await this.isAncestor(spec.repo, remote, local)) return { pulled: false, local, remote, diverged: false };
    if (!(await this.isAncestor(spec.repo, local, remote))) return { pulled: false, local, remote, diverged: true };
    const moved = await this.moveBase(spec.repo, spec.base_ref, local, remote, `Fast-forward ${spec.base_ref} to origin/${spec.base_ref}`);
    if (!moved) throw new Error(`\`${spec.base_ref}\` moved while it was fast-forwarded to origin`);
    return { pulled: true, from: local, to: remote, not_updated: moved.not_updated };
  }

  /**
   * A base reconcile (design 05-sources, Base reconcile): fetches only origin's base, also on the local route, and
   * creates the local branch `branch` at the local base when it is missing (a conditional ref update that never moves
   * an existing branch, so a retry resumes it). Objects and that one ref only.
   */
  async startReconcile(spec: ReconcileSpec): Promise<ReconcileStart> {
    safeRef(spec.base_ref);
    safeRef(spec.branch);
    const origin = await this.fetchRemoteBase(spec.repo, spec.base_ref);
    const local = await this.localCommit(spec.repo, spec.base_ref);
    if (local === null) throw new Error(`the factory repo has no local branch \`${spec.base_ref}\``);
    if ((await this.localCommit(spec.repo, spec.branch)) === null) {
      await this.git(spec.repo, ["update-ref", "-m", `Reconcile ${spec.base_ref} with origin`, `refs/heads/${spec.branch}`, local, ""], false);
    }
    const start = await this.localCommit(spec.repo, spec.branch);
    if (start === null) throw new Error(`the reconcile branch \`${spec.branch}\` could not be made`);
    return { origin, start };
  }

  /**
   * The red-main revert (design 03-risk): the local base at `merge_sha`, whose first parent is `parent`, moves to a
   * commit with `parent`'s tree and git's own revert message (`This reverts commit <merge_sha>, reversing changes made
   * to <parent>`), objects only, then `moveBase` conditionally on the merge. The item's branch, when it is still at the
   * merge's second parent, moves to a commit on top of the revert with the merge's tree, so the next attempt holds the
   * change and a later merge lands it again. A base that already reverts the merge (a repeat, another replica) is
   * `already` and moves nothing.
   */
  async revertLocal(spec: LocalRevertSpec): Promise<LocalRevertResult> {
    safeRef(spec.base_ref);
    safeRef(spec.branch);
    for (const sha of [spec.merge_sha, spec.parent]) if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`not a commit sha: ${JSON.stringify(sha)}`);
    const tip = await this.localCommit(spec.repo, spec.base_ref);
    if (tip === null) return { reverted: false, refused: `the factory repo has no local branch \`${spec.base_ref}\`` };
    if (tip !== spec.merge_sha) {
      if (await this.reverts(spec.repo, tip, spec)) return { reverted: true, sha: tip, already: true, branch_reapplied: false };
      return { reverted: false, refused: `\`${spec.base_ref}\` is at \`${tip}\`, not at the merge` };
    }
    const [, first, second] = (await this.git(spec.repo, ["rev-list", "--parents", "-n", "1", spec.merge_sha])).stdout.trim().split(" ");
    if (first !== spec.parent) return { reverted: false, refused: `the merge's first parent is \`${first ?? "none"}\`, not the green base` };
    const subject = (await this.git(spec.repo, ["log", "-1", "--format=%s", spec.merge_sha])).stdout.trim();
    const message = `Revert "${subject}"\n\nThis reverts commit ${spec.merge_sha}, reversing\nchanges made to ${spec.parent}.`;
    const sha = await this.commitMerge(spec.repo, await this.treeOf(spec.repo, spec.parent), [spec.merge_sha], message, spec.identity);
    if (!(await this.moveBase(spec.repo, spec.base_ref, spec.merge_sha, sha, message))) {
      const now = await this.localCommit(spec.repo, spec.base_ref);
      if (now !== null && (await this.reverts(spec.repo, now, spec))) return { reverted: true, sha: now, already: true, branch_reapplied: false };
      return { reverted: false, refused: `\`${spec.base_ref}\` moved while the merge was reverted` };
    }
    let branch_reapplied = false;
    if (second !== undefined && (await this.localCommit(spec.repo, spec.branch)) === second) {
      const again = `Apply ${spec.branch} again\n\n\`${spec.base_ref}\` reverted its merge ${spec.merge_sha} as ${sha}; this puts the change back on the branch for its next attempt.`;
      const put = await this.commitMerge(spec.repo, await this.treeOf(spec.repo, spec.merge_sha), [sha], again, spec.identity);
      branch_reapplied = (await this.git(spec.repo, ["update-ref", "-m", `Apply ${spec.branch} again`, `refs/heads/${spec.branch}`, put, second], false)).exit_code === 0;
    }
    return { reverted: true, sha, already: false, branch_reapplied };
  }

  /** Whether `commit` reverts `spec.merge_sha`: its first parent is the merge and its tree is `spec.parent`'s. */
  private async reverts(repo: string, commit: string, spec: LocalRevertSpec): Promise<boolean> {
    const parent = await this.git(repo, ["rev-parse", "--verify", "--quiet", `${commit}^1`], false);
    return parent.exit_code === 0 && parent.stdout.trim() === spec.merge_sha && (await this.treeOf(repo, commit)) === (await this.treeOf(repo, spec.parent));
  }

  private async treeOf(repo: string, commit: string): Promise<string> {
    return (await this.git(repo, ["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`])).stdout.trim();
  }

  /**
   * Moves `refs/heads/<base>` from `old` to `sha`, conditionally: null, changing nothing, when it moved meanwhile.
   * Each checkout of the base (a worktree whose HEAD names it, such as the owner's) stays consistent: a clean one is
   * fast-forwarded (its index and files, with `read-tree -m -u`, hooks off); one with uncommitted changes keeps its
   * HEAD commit, index and files, its HEAD detached at `old`, and is returned in `not_updated`.
   */
  private async moveBase(repo: string, base: string, old: string, sha: string, message: string): Promise<{ not_updated: string[] } | null> {
    const clean: string[] = [];
    const dirty: string[] = [];
    for (const path of await this.checkoutsOf(repo, base)) {
      const status = await this.git(path, ["status", "--porcelain", "--untracked-files=no"]);
      (status.stdout.trim() === "" ? clean : dirty).push(path);
    }
    for (const path of dirty) await this.git(path, ["update-ref", "--no-deref", "HEAD", old]);
    const moved = await this.git(repo, ["update-ref", "-m", message.split("\n")[0]!, `refs/heads/${base}`, sha, old], false);
    if (moved.exit_code !== 0) {
      for (const path of dirty) await this.git(path, ["symbolic-ref", "HEAD", `refs/heads/${base}`], false);
      return null;
    }
    const hooks = await this.emptyHooks();
    for (const path of clean) {
      const ff = await this.git(path, ["-c", `core.hooksPath=${hooks}`, "read-tree", "-m", "-u", old, sha], false);
      if (ff.exit_code === 0) continue;
      // An untracked file in the way, or a change made meanwhile: leave it as it was, like a dirty one.
      await this.git(path, ["update-ref", "--no-deref", "HEAD", old], false);
      dirty.push(path);
    }
    return { not_updated: dirty };
  }

  /** The worktrees of the factory repo whose HEAD names `refs/heads/<base>`, by path. */
  private async checkoutsOf(repo: string, base: string): Promise<string[]> {
    const worktrees = (await this.git(repo, ["worktree", "list", "--porcelain"])).stdout.split("\n\n");
    return worktrees
      .filter((w) => w.split("\n").includes(`branch refs/heads/${base}`))
      .map((w) => w.split("\n")[0]!.replace(/^worktree /, ""));
  }

  /** A merge commit of `tree` with `parents`, by the factory's git identity: only an object, no ref moves. */
  private async commitMerge(repo: string, tree: string, parents: readonly string[], message: string, who: { name: string; email: string }): Promise<string> {
    const identity = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email };
    const args = ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message];
    return (await this.git(repo, args, true, identity)).stdout.trim();
  }

  private async isAncestor(repo: string, ancestor: string, of: string): Promise<boolean> {
    return (await this.git(repo, ["merge-base", "--is-ancestor", ancestor, of], false)).exit_code === 0;
  }

  /**
   * Runs `spec.checks` in order on `sha` in a temporary detached worktree of the factory repo under the worktrees
   * dir, with the host's base env and no hook. Null when every one passed; otherwise why the merge stops. The
   * worktree is removed whatever the outcome.
   */
  private async checkMerge(spec: LocalMergeSpec, sha: string): Promise<string | null> {
    if (spec.checks.length === 0) return null;
    await mkdir(this.worktreesDir, { recursive: true });
    const dir = await mkdtemp(join(this.worktreesDir, ".merge-"));
    const hooks = await this.emptyHooks();
    try {
      await this.git(spec.repo, ["-c", `core.hooksPath=${hooks}`, "worktree", "add", "--quiet", "--detach", dir, sha]);
      for (const cmd of spec.checks) {
        const r = await this.run(cmd, { cwd: dir, env: baseEnv(), timeout_ms: spec.timeout_ms });
        if (r.exit_code !== 0) {
          return `\`${cmd.join(" ")}\` ${r.timed_out ? "timed out" : `exited ${r.exit_code}`} on the merged commit, so \`${spec.base_ref}\` did not move; fix it on the branch and run the merge again`;
        }
      }
      return null;
    } finally {
      await this.git(spec.repo, ["worktree", "remove", "--force", dir], false);
      await rm(dir, { recursive: true, force: true });
      await this.git(spec.repo, ["worktree", "prune"], false);
    }
  }

  /** The commit of the factory repo's local branch `branch`, or null when there is none. */
  private async localCommit(repo: string, branch: string): Promise<string | null> {
    const r = await this.git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}^{commit}`], false);
    return r.exit_code === 0 ? r.stdout.trim() : null;
  }

  /**
   * `git merge-tree --write-tree` in the factory repo: only objects. Exit 0: clean, `tree` the merged tree. Exit 1:
   * the conflicting paths (after the tree id), each once, sorted. Anything else throws.
   */
  private async mergeTree(repo: string, base: string, head: string): Promise<{ tree: string; conflicts: string[] }> {
    const r = await this.git(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, head], false);
    if (r.exit_code !== 0 && r.exit_code !== 1) throw gitError(["merge-tree"], r);
    const [tree = "", ...files] = r.stdout.split("\n").filter((l) => l.length > 0);
    return { tree, conflicts: r.exit_code === 0 ? [] : [...new Set(files)].sort() };
  }

  /** A fetch in the factory checkout: one at a time per repo path, a lost ref-lock race retried. */
  private fetch(repo: string, args: string[]): Promise<ExecResult> {
    return this.serialized(repo, () => this.fetchWithRetry(repo, args));
  }

  /** Runs `fn` after every earlier call for `repo` on this host has settled, whatever their outcome. */
  private serialized<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const key = resolve(repo);
    const next = (fetchChains.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    fetchChains.set(key, tail);
    void tail.then(() => {
      if (fetchChains.get(key) === tail) fetchChains.delete(key);
    });
    return next;
  }

  /**
   * A fetch whose failure names a ref lock is retried up to REF_LOCK_RETRIES times: another git process on the
   * checkout (the owner's, or another host process) moved the ref under it. Any other failure throws at once.
   */
  private async fetchWithRetry(repo: string, args: string[]): Promise<ExecResult> {
    for (let attempt = 0; ; attempt++) {
      const r = await this.git(repo, args, false);
      if (r.exit_code === 0) return r;
      if (attempt >= REF_LOCK_RETRIES || !REF_LOCK.test(r.stderr)) throw gitError(args, r);
      await this.wait(RETRY_BASE_MS * 2 ** attempt);
    }
  }

  protected async git(cwd: string, args: string[], check = true, env: Record<string, string> = {}, stdin?: string): Promise<ExecResult> {
    const r = await this.run(["git", "-C", cwd, ...args], { cwd, env: baseEnv({ ...env, GIT_TERMINAL_PROMPT: "0" }), ...(stdin !== undefined && { stdin }) });
    if (check && r.exit_code !== 0) throw gitError(args, r);
    return r;
  }
}

function safeRef(b: string): void {
  if (!SAFE_BRANCH.test(b) || b.includes("..")) throw new Error(`refusing branch ${JSON.stringify(b)}`);
}

function safePath(p: string): void {
  if (!SAFE_PATH.test(p)) throw new Error(`refusing path ${JSON.stringify(p)}`);
}

function gitError(args: readonly string[], r: ExecResult): Error {
  return new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
}
