import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryStatus } from "../src/ui/factory-status.js";
import { REVISION_STAMP, olderThanFactory, parseRevision, serverRevision } from "../src/ui/system-actions.js";
import { buildRevision } from "../web/vite.config.js";
import { system } from "./helpers/store.js";
import { REV_A, REV_B, codes, setup } from "./helpers/system-actions.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("system actions: revisions", () => {
  it("a dashboard built from another revision than the server's is listed; an equal or absent one is not", async () => {
    const { overview } = await setup({ revision: REV_A });
    expect(codes(await overview(`?rev=${REV_A}`))).toEqual([]);
    expect(codes(await overview())).toEqual([]);
    const o = await overview(`?rev=${REV_B}`);
    expect(o.system_actions).toMatchObject([{ code: "revision_mismatch", text: "Dashboard out of date: it was built from bbbbbbb, the server runs aaaaaaa", command: "reload / restart `factory ui`" }]);
  });

  it("a UI server on another revision than the running factory is listed", async () => {
    const factory = { state: "running", rev: REV_B, target_rev: null, child_pid: 1, since: "x", workers: 1 } as FactoryStatus;
    const o = await (await setup({ revision: REV_A, factory })).overview();
    expect(o.system_actions).toMatchObject([{ code: "revision_mismatch", text: "UI server and factory differ: the UI runs aaaaaaa, the factory bbbbbbb", command: "restart the older: `factory ui` or `factory dev`" }]);
  });

  it("server_rev is the build stamp in dist/, not the checkout's HEAD: a docs-only move, a web/ change and an old page", async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-stamp-"));
    try {
      const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: root, encoding: "utf8" }).trim();
      const commit = (file: string, text: string) => {
        mkdirSync(join(root, file, ".."), { recursive: true });
        writeFileSync(join(root, file), text);
        git("add", "-A");
        git("commit", "-q", "-m", file);
        return git("rev-parse", "HEAD");
      };
      // What a build does at the checkout's HEAD: scripts/build.mjs stamps dist/ (tests/build.test.ts), Vite builds the page's in.
      const buildServer = () => { mkdirSync(join(root, "dist"), { recursive: true }); writeFileSync(join(root, "dist", REVISION_STAMP), `${git("rev-parse", "HEAD")}\n`); };
      const buildPage = () => buildRevision(root)!;
      const overviewAt = async (page: string) => (await setup({ revision: await serverRevision(root) })).overview(`?rev=${page}`);
      git("init", "-q");
      const built = commit("web/app.ts", "1");
      buildServer();
      const page = buildPage();
      expect(page).toBe(built);

      // A docs-only move: the checkout moves, nothing is rebuilt, the server keeps its build's stamp.
      const moved = commit("docs/a.md", "docs");
      expect(git("rev-parse", "HEAD")).toBe(moved);
      expect(await serverRevision(root)).toBe(built);
      expect(codes(await overviewAt(page))).toEqual([]);

      // A real web/ change: rebuilt; the page loaded before it is older than its server and is told to reload.
      const changed = commit("web/app.ts", "2");
      buildServer();
      expect(await serverRevision(root)).toBe(changed);
      const old = await overviewAt(page);
      expect(old.system_actions).toEqual([expect.objectContaining({
        code: "revision_mismatch",
        text: `Dashboard out of date: it was built from ${page.slice(0, 7)}, the server runs ${changed.slice(0, 7)}`,
        command: "reload / restart `factory ui`",
      })]);
      // After a reload the page and the server carry the same build stamp.
      const reloaded = buildPage();
      expect(reloaded).toBe(changed);
      expect(codes(await overviewAt(reloaded))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a dist/ without a stamp (an older build) gives server_rev null and no banner", async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-stamp-"));
    try {
      mkdirSync(join(root, "dist"));
      expect(await serverRevision(root)).toBeNull();
      writeFileSync(join(root, "dist", REVISION_STAMP), "not a revision\n");
      expect(await serverRevision(root)).toBeNull();
      const o = await (await setup({ revision: await serverRevision(root) })).overview(`?rev=${REV_B}`);
      expect(o.server_rev).toBeNull();
      expect(codes(o)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("only a hex commit id counts as a dashboard revision", () => {
    expect(parseRevision(REV_A)).toBe(REV_A);
    expect(parseRevision("abc1234")).toBe("abc1234");
    expect(parseRevision("<script>")).toBeNull();
    expect(parseRevision(null)).toBeNull();
  });

  it("a hand-started UI server stops only when the factory runs a newer commit of the same line", async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-rev-"));
    try {
      const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: root, encoding: "utf8" }).trim();
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "a");
      const a = git("rev-parse", "HEAD");
      git("commit", "-q", "--allow-empty", "-m", "b");
      const b = git("rev-parse", "HEAD");
      git("checkout", "-q", "-b", "side", a);
      git("commit", "-q", "--allow-empty", "-m", "c");
      const c = git("rev-parse", "HEAD");
      expect(await olderThanFactory(root, a, b)).toContain("the factory runs the newer");
      expect(await olderThanFactory(root, b, a)).toBeNull(); // this page is newer: keep serving
      expect(await olderThanFactory(root, c, b)).toBeNull(); // another branch: git cannot order them
      expect(await olderThanFactory(root, a, a)).toBeNull();
      expect(await olderThanFactory(root, null, b)).toBeNull();
      expect(await olderThanFactory(root, a, null)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
