// The built-in factory context (design 08-contexts): the factory repo read through git at origin/main (refs/heads/main
// when there is no origin/main), never the working tree; denied paths (deny_paths, `.env` files other than
// `.env.example`) are never listed or read; on by default, contexts_enabled switches it off. Real git in a temp repo
// with no remote (origin/main is a ref set with update-ref); no model.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { effectiveContexts } from "../src/api/capabilities/contexts.js";
import { type ContextReader, contextTools } from "../src/core/contexts.js";
import { type SettingsBase } from "../src/core/settings.js";
import type { UserId } from "../src/shared/types.js";
import { FACTORY_CONTEXT, factoryContextParts, factoryRepoContext, factoryRepoReader } from "../src/impl/broker/factory-repo-context.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { ServerDeps } from "../src/ui/server.js";
import { git } from "./helpers/git-fixture.js";
import { newStore } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

function commit(repo: string, files: Record<string, string>, msg: string): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", msg);
}

/** A repo whose main holds the committed files; with `origin`, origin/main points at the first commit and main moves on. */
function repoWith(o: { origin: boolean }): string {
  const repo = tempDir("factory-ctx-", { real: true });
  git(repo, "init", "--quiet", "-b", "main");
  commit(repo, {
    "README.md": "the factory at origin\n", "src/a.ts": "export const a = 'needle at origin';\n",
    ".env": "TOKEN=sk-live-secret\n", "config/.env.local": "KEY=secret-local\n", ".env.example": "TOKEN=\n",
    "secrets/key.txt": "needle secret file\n",
  }, "origin");
  if (o.origin) {
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    commit(repo, { "README.md": "the factory on local main\n", "src/new.ts": "needle only on main\n" }, "local");
  }
  writeFileSync(join(repo, "README.md"), "the working tree\n");
  writeFileSync(join(repo, "untracked.ts"), "needle in the working tree\n");
  return repo;
}

const SCANNER = new PatternEgressScanner(async () => []);
const toolsOver = (repo: string, deny_paths: readonly string[] = ["secrets"]) => {
  const fs: ContextReader = { list: async () => [], read: async () => { throw new Error("no fs read"); }, realpath: async () => null };
  const { builtin, reader } = factoryContextParts({ repo, deny_paths, base: "main", other: fs });
  const [search, read] = contextTools([builtin], reader, SCANNER);
  return { search: search!, read: read! };
};

describe("context_read over the factory context", () => {
  it("reads a file of the repo at origin/main, not the working tree or local main", async () => {
    const { read } = toolsOver(repoWith({ origin: true }));
    const r = await read.call({ context: FACTORY_CONTEXT, path: "README.md" });
    expect(r).toMatchObject({ ok: true, content: { context: "factory", path: "README.md", text: "the factory at origin\n" } });
    expect(await read.call({ context: FACTORY_CONTEXT, path: "src/new.ts" })).toMatchObject({ ok: false, error_code: "not_found" });
    expect(await read.call({ context: FACTORY_CONTEXT, path: "untracked.ts" })).toMatchObject({ ok: false, error_code: "not_found" });
  });

  it("refuses .env, other .env files and deny_paths, with no file content; .env.example is read", async () => {
    const { read } = toolsOver(repoWith({ origin: true }));
    for (const path of [".env", "config/.env.local", "secrets/key.txt", "secrets", "src/../.env"]) {
      const r = await read.call({ context: FACTORY_CONTEXT, path });
      expect(r, path).toMatchObject({ ok: false });
      expect(JSON.stringify(r)).not.toMatch(/sk-live-secret|secret-local|needle secret/);
    }
    expect(await read.call({ context: FACTORY_CONTEXT, path: ".env.example" })).toMatchObject({ ok: true, content: { text: "TOKEN=\n" } });
  });

  it("refuses a path that leaves the repo", async () => {
    const { read } = toolsOver(repoWith({ origin: true }));
    expect(await read.call({ context: FACTORY_CONTEXT, path: "../../etc/passwd" })).toMatchObject({ ok: false });
  });
});

describe("context_search over the factory context", () => {
  it("matches only files at origin/main and skips denied paths", async () => {
    const { search } = toolsOver(repoWith({ origin: true }));
    const r = await search.call({ query: "needle" }) as { ok: true; content: { hits: { path: string }[] } };
    expect(r.ok).toBe(true);
    expect(r.content.hits.map((h) => h.path)).toEqual(["src/a.ts"]);
    const names = await search.call({ query: "env" }) as { content: { hits: { path: string }[] } };
    expect(names.content.hits.map((h) => h.path)).not.toContain("config/.env.local");
    const secret = await search.call({ query: "key" }) as { content: { hits: { path: string }[] } };
    expect(secret.content.hits.map((h) => h.path)).not.toContain("secrets/key.txt");
  });
});

describe("the factory context's ref", () => {
  it("falls back to refs/heads/main when origin/main does not exist", async () => {
    const { read } = toolsOver(repoWith({ origin: false }));
    expect(await read.call({ context: FACTORY_CONTEXT, path: "README.md" })).toMatchObject({ ok: true, content: { text: "the factory at origin\n" } });
  });

  it("asks git for origin/main first, then refs/heads/main", async () => {
    const asked: string[] = [];
    const reader = factoryRepoReader({
      repo: "/r", deny_paths: [],
      git: async (_repo, args) => (asked.push(args.at(-1)!), { exit_code: 1, signal: null, stdout: "", stderr: "", timed_out: false }),
    });
    expect(await reader.realpath("/r/README.md")).toBeNull();
    expect(asked).toEqual(["origin/main^{commit}", "refs/heads/main^{commit}"]);
  });
});

describe("the factory context is on by default", () => {
  async function on(switches?: Record<string, boolean>) {
    const clock = new FakeClock("2026-12-12T09:00:00.000Z");
    const { store } = await newStore(clock);
    if (switches) await store.setSettingOverride({ key: "contexts_enabled", project: "", value: JSON.stringify(switches), actor: "local:owner" as UserId });
    const base: SettingsBase = { file: {}, layers: { defaults: {}, projects: {} } };
    const reader: ContextReader = { list: async () => [], read: async () => "", realpath: async (p) => p };
    const check = { home: "/h", expand: (p: string) => p, real: () => null, repo: "/r", state: "/r/.factory", deny_paths: [] };
    const d = { store, clock, settings: { base, contexts: { entries: [], reader, check, builtin: factoryRepoContext("/r") } } } as unknown as ServerDeps;
    return effectiveContexts(d);
  }

  it("is on with no contexts config, and not in the owner's stored list", async () => {
    const e = await on();
    expect(e.on.map((c) => c.name)).toContain(FACTORY_CONTEXT);
    expect(e.all.map((c) => c.name)).not.toContain(FACTORY_CONTEXT);
  });

  it("contexts_enabled switches it off", async () => {
    expect((await on({ [FACTORY_CONTEXT]: false })).on.map((c) => c.name)).not.toContain(FACTORY_CONTEXT);
  });
});
