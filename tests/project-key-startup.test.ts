import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROJECT_RETRY_MS, build, startupProject } from "../src/compose.js";
import { loadConfig, resolvedConfig } from "../src/load-config.js";
import { resolveProject } from "../src/impl/github/forge.plugin.js";
import { projectKeyCursor, projectLabelCursor } from "../src/shared/project.js";
import { saveProject, saveProjectLabel } from "../src/core/project-labels.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { GitHubError } from "../src/impl/github/github-client.js";
import { projectKeyChecks } from "../src/ui/factory-status.js";
import { REGISTRY, withPlugin } from "../src/plugins.js";
import { GitHubForge } from "../src/impl/github/github-forge.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { PROJECT, config, recordingLog } from "./helpers/fakes/config.js";
import { fakeGitHubAccess } from "./helpers/fakes/github.js";
import { issue, system } from "./helpers/store.js";
import { KEY, NODE_ID, rawStore } from "./helpers/project-key.js";
import { tempDir } from "./helpers/temp-dir.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("startup resolution", () => {
  it("resolves the configured repo to its key and current label", async () => {
    const ref = await resolveProject({ repoIdentity: async () => ({ node_id: NODE_ID, owner: "o", name: "r", host: "github.com" }) }, { owner: "o", name: "r" });
    expect(ref).toEqual({ key: KEY, label: "github.com/o/r" });
  });

  it("a repo that cannot be resolved fails with a message naming the configured repo and the reason", async () => {
    const failing = { repoIdentity: async () => Promise.reject(new Error("GitHub GET /repos/o/r → 404 Not Found")) };
    const err = await resolveProject(failing, { owner: "o", name: "r" }).then(() => null, (e: Error) => e);
    expect(err?.message).toContain("o/r");
    expect(err?.message).toContain("404 Not Found");
  });

  /** A config dir like the checked-in one, on SQLite. */
  function root(): string {
    const real = JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")) as Record<string, unknown>;
    const dir = tempDir("sf-project-");
    mkdirSync(join(dir, "prompts"));
    for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
    const file = { ...real, store: { type: "sqlite" }, plugins: { ...(real.plugins as object), awake: "none" }, state_dir: "state", worktrees_dir: "wt" };
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify(file));
    writeFileSync(join(dir, "secrets.env"), "GITHUB_TOKEN=gh\nSF_PASSPORT_KEY=abababababababababababababababababababababababababababababababab\n");
    vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets.env"));
    return dir;
  }

  it("build() on a first start stops with the configured repo and the reason when GitHub says 401 (bad credentials)", async () => {
    const loaded = await loadConfig(root());
    const { owner, name } = loaded.config.repo;
    const failing = { repoIdentity: async () => Promise.reject(new GitHubError(401, "GitHub GET /repos/o/r → 401 Bad credentials")) };
    const err = await build(loaded, { clock: new FakeClock(), repoLookup: failing }).then(() => null, (e: Error) => e);
    expect(err?.message).toContain(`${owner}/${name}`);
    expect(err?.message).toContain("Bad credentials");
  });

  /** What GitHub answers an installation whose hourly calls are used up (the 2026-11-07 startup crash). */
  const rateLimited = () => new GitHubError(403, "GitHub GET /repos/o/r → 403 API rate limit exceeded for installation ID 1");

  it("build() with the key stored starts while GitHub is rate limited, and the controller processes local commands", async () => {
    const dir = root();
    const file = JSON.parse(readFileSync(join(dir, "factory.config.json"), "utf8")) as { plugins: Record<string, unknown> };
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...file, plugins: { ...file.plugins, source: "local" } }));
    const loaded = await loadConfig(dir);
    // An earlier start resolved the key through GitHub and stored it.
    const first = await build(loaded, { clock: new FakeClock(), repoLookup: { repoIdentity: async (r) => ({ node_id: NODE_ID, ...r, host: "github.com" }) } });
    const { item } = await first.store.createWorkItem(
      { source: { type: "local", id: "local-1", link: "local:local-1" }, requester_id: "local:owner" as UserId, project: first.project.key, problem: "p", resources: [] },
      system,
    );
    await first.close();

    const lookups: string[] = [];
    const limited = { repoIdentity: async (r: { owner: string; name: string }) => (lookups.push(`${r.owner}/${r.name}`), Promise.reject(rateLimited())) };
    const built = await build(loaded, { clock: new FakeClock(), repoLookup: limited });
    try {
      expect(built.project).toEqual({ key: KEY, label: `github.com/${loaded.config.repo.owner}/${loaded.config.repo.name}` });
      await built.store.appendCliCommand({ key: "k1", actor: "local:alice", command: "help", args: { item: item.id } });
      await built.controller.tickIntake();
      expect((await built.store.listItemMessages(item.id)).length).toBe(1);
    } finally {
      await built.close();
    }
    // One background read, its failure logged: the start did not wait on it.
    expect(lookups).toHaveLength(1);
  });

  it("build() on a first start waits and retries while GitHub is rate limited, then stores the key", async () => {
    const loaded = await loadConfig(root());
    const clock = new FakeClock();
    let calls = 0;
    const lookup = {
      repoIdentity: async (r: { owner: string; name: string }) => (++calls <= 2 ? Promise.reject(rateLimited()) : { node_id: NODE_ID, ...r, host: "github.com" }),
    };
    let built: Awaited<ReturnType<typeof build>> | null = null;
    const starting = build(loaded, { clock, repoLookup: lookup }).then((b) => (built = b));
    for (let i = 0; i < 100 && built === null; i++) {
      await new Promise((r) => setTimeout(r, 5));
      clock.advance(PROJECT_RETRY_MS * 20);
    }
    await starting;
    try {
      expect(calls).toBe(3);
      expect(built!.project.key).toBe(KEY);
      expect(await built!.store.getCursor(projectKeyCursor(loaded.config.repo))).toBe(KEY);
    } finally {
      await built!.close();
    }
  });

  it("build() on a first start stops when its signal aborts while GitHub is down", async () => {
    const loaded = await loadConfig(root());
    const stop = new AbortController();
    const failing = { repoIdentity: async () => Promise.reject(new GitHubError(503, "GitHub GET /repos/o/r → 503 Service Unavailable")) };
    const starting = build(loaded, { clock: new FakeClock(), repoLookup: failing, signal: stop.signal }).then(() => null, (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 20));
    stop.abort(new Error("stopped"));
    expect(await starting).toMatchObject({ message: "stopped" });
  });

  it("the GitHub forge's projectIdentity is the key and label resolveProject gives", async () => {
    const lookup = { repoIdentity: async () => ({ node_id: NODE_ID, owner: "renamed", name: "repo", host: "github.com" }) };
    const forge = new GitHubForge(lookup as never, { owner: "o", name: "r" }, "factory/", "main", { postComment: async () => ({ url: null }), setStatus: async () => {} } as never);
    expect(await forge.projectIdentity()).toEqual({ key: KEY, label: "github.com/renamed/repo" });
    const failing = new GitHubForge({ repoIdentity: async () => Promise.reject(new GitHubError(404, "404 Not Found")) } as never, { owner: "o", name: "r" }, "factory/", "main", {} as never);
    expect(await failing.projectIdentity().catch((e: unknown) => e)).toMatchObject({ permanent: true, message: expect.stringContaining("o/r") });
  });

  it("build() reads the key through the selected forge's projectIdentity, never through the GitHub client", async () => {
    const asked: string[] = [];
    const forge = Object.assign(new FakeForge(new FakeSource()), {
      projectIdentity: async () => (asked.push("forge"), { key: KEY, label: "github.com/o/r" }),
    });
    const access = fakeGitHubAccess({ token: async () => null });
    access.api.repoIdentity = async () => expect.fail("startup called the GitHub client's repository lookup");
    let registry = withPlugin(REGISTRY, "forge", "github", () => forge);
    registry = withPlugin(registry, "github_auth", "app", () => access);
    const loaded = await loadConfig(root(), { registry });
    expect(loaded.plugins.forge).toBe("github");
    const built = await build(loaded, { clock: new FakeClock() });
    try {
      expect(built.project).toEqual({ key: KEY, label: "github.com/o/r" });
      expect(asked).toEqual(["forge"]);
    } finally {
      await built.close();
    }
  });

  it("build() with a GitHub plugin but no forge keeps the stored key, else takes the local key, with no GitHub call", async () => {
    const dir = root();
    const file = JSON.parse(readFileSync(join(dir, "factory.config.json"), "utf8")) as { plugins: Record<string, unknown> };
    writeFileSync(join(dir, "factory.config.json"), JSON.stringify({ ...file, plugins: { ...file.plugins, source: "local" } }));
    const access = fakeGitHubAccess({ token: async () => null });
    access.api.repoIdentity = async () => expect.fail("startup called the GitHub client's repository lookup");
    const loaded = await loadConfig(dir, { registry: withPlugin(REGISTRY, "github_auth", "app", () => access) });
    expect(loaded.plugins.forge).toBeUndefined();
    const first = await build(loaded, { clock: new FakeClock() });
    expect(first.project.key).toMatch(/^local:local:/);
    await saveProject(first.store, loaded.config.repo, { key: KEY, label: "github.com/o/r" });
    await first.close();
    const again = await build(loaded, { clock: new FakeClock() });
    expect(again.project.key).toBe(KEY);
    await again.close();
  });

  it("a store from before the key cursor finds the key by its label, with no GitHub answer, and stores the key", async () => {
    const f = await rawStore();
    await saveProjectLabel(f.store, { key: KEY, label: "github.com/o/r" });
    await f.store.createWorkItem({ ...issue(1), project: KEY }, system);
    const log = recordingLog();
    const { project, refreshed } = await startupProject({
      store: f.store, identify: () => resolveProject({ repoIdentity: async () => Promise.reject(rateLimited()) }, { owner: "o", name: "r" }),
      repo: { owner: "o", name: "r" }, clock: f.clock, log,
    });
    await refreshed;
    expect(project).toEqual({ key: KEY, label: "github.com/o/r" });
    expect(await f.store.getCursor(projectKeyCursor({ owner: "o", name: "r" }))).toBe(KEY);
    expect(log.lines.filter((l) => l.level === "warn").map((l) => l.msg)).toEqual(["GitHub unreachable at startup; using the stored project key"]);
  });

  it("health warns while the configured repo's key is not stored, and not once it is", async () => {
    const f = await rawStore();
    const repo = { owner: "o", name: "r" };
    expect(await projectKeyChecks(f.store, repo)).toEqual([{ ok: false, warn: true, msg: expect.stringContaining("o/r not stored yet") }]);
    await saveProject(f.store, repo, { key: KEY, label: "github.com/o/r" });
    expect(await projectKeyChecks(f.store, repo)).toEqual([]);
  });

  it("build() uses the key for writes and stores the label refreshed from GitHub", async () => {
    const loaded = await loadConfig(root());
    const lookup = { repoIdentity: async () => ({ node_id: NODE_ID, owner: "renamed", name: "repo", host: "github.com" }) };
    const built = await build(loaded, { clock: new FakeClock(), repoLookup: lookup });
    try {
      expect(built.project).toEqual({ key: KEY, label: "github.com/renamed/repo" });
      expect(await built.store.getCursor(projectLabelCursor(KEY))).toBe("github.com/renamed/repo");
    } finally {
      await built.close();
    }
  });

  it("per-project settings written under owner/name apply under the key", () => {
    const loaded = { ...config, settings: { ...config.settings, projects: { "o/r": { max_attempts: 1 } } } };
    const c = resolvedConfig(loaded, PROJECT);
    expect(c.settings.projects).toEqual({ [PROJECT.key]: { max_attempts: 1 } });
  });
});
