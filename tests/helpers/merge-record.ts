import type { Tier, SourceType, WorkItem, WorkItemId } from "../../src/shared/types.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import type { Sandbox } from "../../src/interfaces/sandbox.js";
import { FakeAuth, FakeSandbox } from "./fakes/runner.js";
import { FakeForge } from "./fakes/forge.js";
import { FakeSource } from "./fakes/source.js";
import { alice, cleanScanner, config, silent } from "./fakes/config.js";
import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { issue, newStore, system } from "./store.js";

let seeded = 0;

/**
 * Seeds `tier`'s merge record (design 06-measurement) through the store's own merge transition: `merges` closed,
 * merged items (default 50, a met record), the last `bad` of them reverted. The clock moves 1 ms per merge, so the
 * record's order is the seeding order. Returns the merged items' ids, oldest first.
 */
export async function seedMergeRecord(
  store: FactoryStore, clock: FakeClock, o: { tier: Tier; merges?: number; bad?: number },
): Promise<string[]> {
  const ids: string[] = [];
  const merges = o.merges ?? 50;
  for (let i = 0; i < merges; i++) {
    const n = 900_000 + ++seeded;
    const { item } = await store.createWorkItem(issue(n), system);
    clock.advance(1);
    const r = await store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "pr_merged",
      patch: { stage: "CLOSED", close_reason: "completed", merge_sha: `seed${n}`, tier: o.tier, blocked_on: "none", blocked_reason: null },
    });
    if (!r.ok) throw new Error(r.reason);
    if (i >= merges - (o.bad ?? 0)) {
      const rev = await store.transition({ id: item.id, expected_version: r.item.version, patch: {}, actor: system, reason: "reverted" });
      if (!rev.ok) throw new Error(rev.reason);
    }
    ids.push(item.id);
  }
  return ids;
}

// Shared setup of the merge check tests (merge-check*.test.ts, merge-queue-ui-check.test.ts).

export const PR = 7;

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
}

export function commit(dir: string, file: string, text: string, msg: string) {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "--quiet", "-m", msg);
}

/**
 * An origin, the factory checkout (`repo`, the person's working checkout) and a second clone (`other`) that
 * pushes the newer base and the factory branch.
 */
export function repos() {
  const root = mkdtempSync(join(tmpdir(), "sf-merge-check-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const other = join(root, "other");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  for (const dir of [repo, other]) {
    git(root, "clone", "--quiet", origin, dir);
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "t");
  }
  commit(other, "a.txt", "one\ntwo\nthree\n", "init");
  commit(other, "b.txt", "bee\n", "b");
  git(other, "push", "--quiet", "origin", "main");
  git(repo, "pull", "--quiet", "origin", "main");
  return { root, repo, other };
}

/** Pushes `factory/<id>` from `other`, branching off main, with `file` set to `text`. */
export function pushBranch(other: string, id: string, file: string, text: string) {
  git(other, "checkout", "--quiet", "-b", `factory/${id}`, "main");
  commit(other, file, text, `branch ${id}`);
  git(other, "push", "--quiet", "origin", `factory/${id}`);
  git(other, "checkout", "--quiet", "main");
}

/** Pushes a newer main from `other` with `file` set to `text`. */
export function pushBase(other: string, file: string, text: string) {
  commit(other, file, text, "newer base");
  git(other, "push", "--quiet", "origin", "main");
}

/** `type`: the item's source type, so a controller with only that source applies its transitions. */
export async function readyItem(store: FactoryStore, n: number, type: SourceType = "github_issue", change_ref: string | null = String(PR)): Promise<WorkItem> {
  const { item } = await store.createWorkItem({ ...issue(n), source: { ...issue(n).source, type } }, system);
  const r = await store.transition({
    id: item.id, expected_version: item.version, actor: system, reason: "seed",
    patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", change_ref },
  });
  if (!r.ok) throw new Error(r.reason);
  return r.item;
}

export async function setup(opts: { sandbox: Sandbox; repo?: string; source?: FakeSource; local_only?: true; forge?: FakeForge }) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const source = opts.source ?? new FakeSource();
  const cfg = { ...config, repo: { ...config.repo, path: opts.repo ?? "/repo" }, ...(opts.local_only ? { local_only: true as const } : {}) };
  const controller = new ControllerRole({
    store, source, auth: new FakeAuth(), clock, config: cfg, log: silent, scanner: cleanScanner, sandbox: opts.sandbox, ...(opts.forge ? { forge: opts.forge } : {}),
  });
  return { clock, store, source, controller };
}

export const updates = async (store: FactoryStore, id: WorkItemId) => (await store.listRuns(id)).filter((r) => r.kind === "update");

/** The checkout's HEAD, index and working tree, as text. */
export function checkoutState(repo: string): string {
  return [
    git(repo, "rev-parse", "HEAD"),
    git(repo, "symbolic-ref", "HEAD"),
    git(repo, "ls-files", "--stage"),
    git(repo, "status", "--porcelain=v1", "--untracked-files=all"),
    git(repo, "diff"),
    git(repo, "diff", "--cached"),
    readFileSync(join(repo, "a.txt"), "utf8"),
    readFileSync(join(repo, "b.txt"), "utf8"),
  ].join("\n--\n");
}

/** A sandbox whose fetches and merge check are scripted and counted. */
export class CountingSandbox extends FakeSandbox {
  base = "b".repeat(40);
  heads: Record<string, string | null> = {};
  result: { mergeable: boolean; conflicts: string[] } = { mergeable: false, conflicts: ["src/x.ts", "src/y.ts"] };
  calls = { updateBase: 0, fetchBranch: 0, mergeCheck: 0 };
  override async updateBase(): Promise<string> {
    this.calls.updateBase++;
    return this.base;
  }
  async fetchBranch(spec: { repo: string; branch: string }): Promise<string | null> {
    this.calls.fetchBranch++;
    return this.heads[spec.branch] ?? null;
  }
  async mergeCheck(): Promise<{ mergeable: boolean; conflicts: string[] }> {
    this.calls.mergeCheck++;
    return this.result;
  }
}

export async function counted(opts: { source?: FakeSource } = {}) {
  const sandbox = new CountingSandbox();
  const s = await setup({ sandbox, ...opts });
  const item = await readyItem(s.store, 1, s.source.type);
  sandbox.heads[`factory/${item.id}`] = "a".repeat(40);
  return { ...s, sandbox, item };
}

/**
 * The counting sandbox with the local merge's probe: `localConflicts` reports `local` for every branch, and
 * `localBranch` reads `locals` (the factory repo's local branches; a forge selected reads them there).
 */
export class LocalSandbox extends CountingSandbox {
  local: string[] = ["src/x.ts"];
  locals: Record<string, string | null> = {};
  probes = 0;
  localReads: string[] = [];
  async localBranch(spec: { repo: string; branch: string }): Promise<string | null> {
    this.localReads.push(spec.branch);
    return this.locals[spec.branch] ?? null;
  }
  async localConflicts(): Promise<string[] | null> {
    this.probes++;
    return this.local;
  }
  async mergeLocal(): Promise<never> {
    throw new Error("no merge in these tests");
  }
}

/** A local item (no PR) waiting for a merge, under a controller whose sandbox reads local refs (`local_only`). */
export async function localItem(opts: { local_only?: boolean } = {}) {
  const sandbox = new LocalSandbox();
  const source = new FakeSource("local");
  const s = await setup({ sandbox, source, ...(opts.local_only === false ? { forge: new FakeForge(source) } : { local_only: true as const }) });
  const item = await readyItem(s.store, 1, "local", null);
  sandbox.heads[`factory/${item.id}`] = "a".repeat(40);
  const resolves = async () => (await s.store.listRuns(item.id)).filter((r) => r.kind === "resolve");
  const resolveEvent = (comment_id: string) =>
    ({ kind: "resolve_requested", source: item.source, comment_id, requester: alice, notes: "keep both", pr: null }) as const;
  return { ...s, sandbox, item, resolves, resolveEvent };
}
