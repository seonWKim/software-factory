import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renameClashingMigrations } from "../src/worker/runs/implement/implement-sync.js";
import { clashReason } from "../src/controller/actors/merge-queue/merge-queue.clash.js";

// Real git in a temp repo; the worker is a thin fake over it.
const MAIN = "src/state/migrations/20261201T1000-state-main-one.migration.ts";
const NEW = "src/state/migrations/20261201T1000-state-mine.migration.ts";
const NEW_TEST = "tests/20261201T1000-state-mine.test.ts";
const MOVED = "src/state/migrations/20261201T1001-state-mine.migration.ts";

function setup(opts: { withTest?: boolean; binaryMention?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rename-"));
  const sh = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.email=a@b", "-c", "user.name=a", ...a], { encoding: "utf8" });
  const put = (p: string, t: string) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); };
  sh("init", "-q", "-b", "main");
  put("README.md", "x\n");
  sh("add", "-A"); sh("commit", "-qm", "init");
  sh("checkout", "-qb", "work");
  put(NEW, "export const a = 1;\n");
  if (opts.withTest !== false) put(NEW_TEST, `// tests ${NEW}\n`);
  put("docs/note.md", `see ${NEW} and ${NEW_TEST}\n`);
  sh("add", "-A"); sh("commit", "-qm", "work");
  sh("checkout", "-q", "main");
  put(MAIN, "export const m = 1;\n");
  sh("add", "-A"); sh("commit", "-qm", "main");
  const baseSha = sh("rev-parse", "HEAD").trim();
  sh("checkout", "-q", "work");
  const comments: { body: string; marker: string }[] = [];
  const w = {
    cfg: { repo: { base_branch: "main" }, agent_git_identity: { GIT_AUTHOR_NAME: "bot", GIT_AUTHOR_EMAIL: "b@b", GIT_COMMITTER_NAME: "bot", GIT_COMMITTER_EMAIL: "b@b" } },
    d: { log: { warn: vi.fn(), info: vi.fn() } },
    git: async (_h: unknown, a: string[]) => sh(...a),
    gitWith: async (_h: unknown, a: string[], env: Record<string, string>) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", env: { ...process.env, ...env } }),
    gitRaw: async (_h: unknown, a: string[]) => { const r = spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" }); return { exit_code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }; },
    mergeIO: () => ({
      stage: async (p: string) => (opts.binaryMention && p === "docs/note.md" ? null : readFileSync(join(dir, p), "utf8")),
      write: async (p: string, t: string) => { writeFileSync(join(dir, p), t); sh("add", "--", p); },
    }),
    comment: async (_i: unknown, c: { body: string; marker: string }) => { comments.push(c); },
  };
  const run = () => renameClashingMigrations(w as never, { id: "wi_1" } as never, {} as never, baseSha);
  return { dir, sh, run, comments, baseSha };
}

describe("renameClashingMigrations", () => {
  it("moves the migration and its test to the next free minute in one commit, rewrites mentions, comments once", async () => {
    const f = setup();
    const before = f.sh("rev-list", "--count", "HEAD").trim();
    await f.run();
    expect(existsSync(join(f.dir, MOVED))).toBe(true);
    expect(existsSync(join(f.dir, NEW))).toBe(false);
    expect(existsSync(join(f.dir, "tests/20261201T1001-state-mine.test.ts"))).toBe(true);
    expect(readFileSync(join(f.dir, "docs/note.md"), "utf8")).toBe(`see ${MOVED} and tests/20261201T1001-state-mine.test.ts\n`);
    expect(readFileSync(join(f.dir, "tests/20261201T1001-state-mine.test.ts"), "utf8")).toContain(MOVED);
    expect(Number(f.sh("rev-list", "--count", "HEAD").trim()) - Number(before)).toBe(1);
    expect(f.sh("status", "--porcelain").trim()).toBe("");
    expect(f.comments).toHaveLength(1);
    for (const part of [NEW, MOVED, MAIN]) expect(f.comments[0]!.body).toContain(part);
  });

  it("renames nothing when main does not use the timestamp or already has the migration at that path", async () => {
    const f = setup();
    f.sh("checkout", "-q", "main");
    f.sh("mv", MAIN, "src/state/migrations/20261201T0900-state-main-one.migration.ts");
    f.sh("commit", "-qam", "move main");
    const base = f.sh("rev-parse", "HEAD").trim();
    f.sh("checkout", "-q", "work");
    const head = f.sh("rev-parse", "HEAD").trim();
    const git = async (_h: unknown, a: string[]) => f.sh(...a);
    await renameClashingMigrations({ cfg: { repo: { base_branch: "main" } }, git, comment: vi.fn() } as never, { id: "wi_1" } as never, {} as never, base);
    expect(f.sh("rev-parse", "HEAD").trim()).toBe(head);
  });

  it("leaves a migration main has at the same path alone", async () => {
    const f = setup();
    f.sh("checkout", "-q", "main");
    f.sh("merge", "-q", "--no-edit", "-X", "theirs", "work");
    const base = f.sh("rev-parse", "HEAD").trim();
    f.sh("checkout", "-q", "work");
    const head = f.sh("rev-parse", "HEAD").trim();
    const git = async (_h: unknown, a: string[]) => f.sh(...a);
    await renameClashingMigrations({ cfg: { repo: { base_branch: "main" } }, git, comment: vi.fn() } as never, { id: "wi_1" } as never, {} as never, base);
    expect(f.sh("rev-parse", "HEAD").trim()).toBe(head);
  });

  it("fails with the merge queue's clash text and leaves nothing committed when the test file is missing", async () => {
    const f = setup({ withTest: false });
    const head = f.sh("rev-parse", "HEAD").trim();
    const err = await f.run().catch((e: unknown) => e) as { message: string };
    expect(err.message).toBe(clashReason(NEW, "20261201T1000", `\`${MAIN}\` on \`main\``, "20261201T1001"));
    expect(f.sh("rev-parse", "HEAD").trim()).toBe(head);
    expect(f.comments).toHaveLength(0);
  });

  it("fails the same way when a changed file cannot be rewritten", async () => {
    const f = setup({ binaryMention: true });
    const err = await f.run().catch((e: unknown) => e) as { message: string; code: string };
    expect(err.code).toBe("migration_clash");
    expect(err.message).toContain("rename the migration and its test to 20261201T1001");
  });
});
