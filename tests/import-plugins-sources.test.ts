import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import pluginsCommand from "../src/cli/handlers/plugins/plugins.command.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { SkillRefsStore } from "../src/import/import-plugins.js";
import { readSkillRefs } from "../src/runtime/capabilities/capabilities.js";
import { capabilityRows } from "../src/ui/capabilities-api.js";
import { serverDescriptor } from "../src/import/mcp-servers.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { descriptionHash } from "../src/packs/pack-entries.store.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";
// `factory plugins import` (design 11-plugin-import): scans the user-level Claude Code and Codex configs in a
// temporary HOME, stores MCP servers as pending pack entries with env key names only, and skill references.
import { ME, SENTINEL, SKILL_TEXT, REAL, temp, write, CLAUDE_JSON, home, codeRoot, run, rows } from "./helpers/import-plugins-home.js";


// Every source Claude Code uses (design 11-plugin-import, pointers only): enabled plugins, user commands, the managed
// repo's project files, Claude Desktop and `--from <path>`, each under its own source label.

const REPO_NAME = (REAL.repo as { name: string }).name;

/** `home()` plus an enabled, a disabled and a cache-only Claude Code plugin, two user commands and Claude Desktop. */
function richHome(o: { desktop?: boolean } = {}): string {
  const h = home();
  const cache = join(h, ".claude", "plugins", "cache", "official");
  const plugin = (name: string) => {
    const dir = join(cache, name, "1.0.0");
    write(join(dir, "skills", `${name}-skill`, "SKILL.md"), `# ${name}\n`);
    write(join(dir, ".mcp.json"), JSON.stringify({ [`${name}-mcp`]: { command: "npx", args: [`${name}-tools`], env: { TOKEN: SENTINEL } } }));
    return dir;
  };
  const firebase = plugin("firebase");
  const disabled = plugin("disabled");
  plugin("cached");
  write(join(h, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "firebase@official": true, "disabled@official": false, "cached@official": true } }));
  write(join(h, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2,
    plugins: { "firebase@official": [{ scope: "user", installPath: firebase }], "disabled@official": [{ scope: "user", installPath: disabled }] },
  }));
  write(join(h, ".claude", "commands", "ship.md"), "Ship it.\n");
  write(join(h, ".claude", "commands", "review.md"), "Review it.\n");
  if (o.desktop !== false) {
    write(join(h, "Library", "Application Support", "Claude", "claude_desktop_config.json"), JSON.stringify({ mcpServers: { files: { command: "files-mcp", env: { K: SENTINEL } } } }));
  }
  return h;
}

/** A code root whose managed repo (the code root itself) has a project .mcp.json and a project skill. */
function projectRoot(): string {
  const root = codeRoot();
  write(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { lint: { command: "lint-mcp" } } }));
  write(join(root, ".claude", "skills", "house-style", "SKILL.md"), "# House style\n");
  return root;
}

/** Every file and folder under `dirs` with its mtime and, for a file, its SHA-256. */
function fingerprint(...dirs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (p: string) => {
    const st = statSync(p);
    out[p] = `${st.mtimeMs}:${st.isDirectory() ? "dir" : createHash("sha256").update(readFileSync(p)).digest("hex")}`;
    if (st.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
  };
  for (const d of dirs) walk(d);
  return out;
}

describe("plugins import: every source Claude Code uses", () => {
  it("finds enabled plugins' skills and .mcp.json, user commands, the project's files and Claude Desktop, each with its source label", async () => {
    const root = projectRoot();
    const r = await run(root, richHome(), ["import", "--dry-run"]);
    expect(r.err).toEqual([]);
    expect(r.out.filter((l) => l.startsWith("found "))).toEqual([
      "found skill review-helper from claude",
      "found mcp_server docs from claude",
      "found mcp_server remote from claude",
      "found command review from claude-command",
      "found command ship from claude-command",
      "found skill firebase-skill from claude-plugin:firebase",
      "found mcp_server firebase-mcp from claude-plugin:firebase",
      "found skill deploy from codex",
      "found mcp_server notes from codex",
      "found mcp_server search from codex",
      `found skill house-style from project:${REPO_NAME}`,
      `found mcp_server lint from project:${REPO_NAME}`,
      "found mcp_server files from claude-desktop",
    ]);
    // A disabled plugin, and one only in the cache, are not read.
    expect(r.out.join("\n")).not.toMatch(/disabled|cached/);
    expect(existsSync(join(root, "state"))).toBe(false);
  });

  it("stores commands as kind command under claude-command, and plugin, project and desktop items under their labels", async () => {
    const root = projectRoot();
    const h = richHome();
    const r = await run(root, h, ["import"]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    const { entries, skills } = await rows(root);
    expect(skills.map((x) => [x.source, x.kind, x.name])).toEqual([
      ["claude", "skill", "review-helper"],
      ["claude-command", "command", "review"],
      ["claude-command", "command", "ship"],
      ["claude-plugin:firebase", "skill", "firebase-skill"],
      ["codex", "skill", "deploy"],
      [`project:${REPO_NAME}`, "skill", "house-style"],
    ]);
    expect(skills.find((x) => x.name === "ship")).toMatchObject({ path: join(h, ".claude", "commands", "ship.md"), sha256: createHash("sha256").update("Ship it.\n").digest("hex") });
    expect(entries.map((e) => [e.name, e.source, e.source_key])).toEqual(expect.arrayContaining([
      ["firebase-mcp", "claude-plugin:firebase", "firebase-mcp"],
      ["lint", `project:${REPO_NAME}`, "lint"],
      ["files", "claude-desktop", "files"],
    ]));
    expect(entries.find((e) => e.name === "lint")!.source_file).toBe(join(root, ".mcp.json"));
    expect(JSON.stringify([entries, skills])).not.toContain(SENTINEL);
    expect(JSON.stringify([entries, skills])).not.toMatch(/disabled|cached/);
  });

  it("a missing Claude Desktop config means the source is off, not an error", async () => {
    const r = await run(codeRoot(), richHome({ desktop: false }), ["import", "--dry-run", "--source", "claude-desktop"]);
    expect(r).toMatchObject({ code: 0, err: [] });
    expect(r.out.filter((l) => l.startsWith("found "))).toEqual([]);
  });

  it("--from <path> scans the folder laid out like a plugin and stores its items under folder:<folder name>", async () => {
    const dir = join(temp("sf-import-from-"), "my-kit");
    write(join(dir, "skills", "triage-notes", "SKILL.md"), "# Triage notes\n");
    write(join(dir, "commands", "release.md"), "Release.\n");
    write(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { kit: { command: "kit-mcp" } } }));
    const root = codeRoot();
    const h = home();
    const dry = await run(root, h, ["import", "--dry-run", "--from", dir]);
    expect(dry.out.filter((l) => l.startsWith("found "))).toEqual([
      "found skill triage-notes from folder:my-kit",
      "found command release from folder:my-kit",
      "found mcp_server kit from folder:my-kit",
    ]);
    expect((await run(root, h, ["import", "--from", dir])).code).toBe(0);
    const { entries, skills } = await rows(root);
    expect(skills.map((x) => [x.source, x.kind, x.name])).toEqual([["folder:my-kit", "skill", "triage-notes"], ["folder:my-kit", "command", "release"]].sort());
    expect(entries.map((e) => [e.name, e.source, e.source_file])).toEqual([["kit", "folder:my-kit", join(dir, ".mcp.json")]]);
    const missing = await run(root, h, ["import", "--from", join(dir, "nope")]);
    expect(missing.code).toBe(1);
    expect(missing.err.join("\n")).toMatch(/is not a folder/);
  });

  it("a server key two sources share gets its source label added", async () => {
    const root = projectRoot();
    write(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "project-docs" } } }));
    expect((await run(root, home(), ["import", "--kind", "mcp_server"])).code).toBe(0);
    const { entries } = await rows(root);
    expect(entries.filter((e) => e.source_key === "docs").map((e) => [e.name, e.source])).toEqual([
      ["docs@claude", "claude"],
      [`docs@project:${REPO_NAME}`, `project:${REPO_NAME}`],
    ]);
  });

  it("changes no scanned file or folder: every mtime and SHA-256 is the same after a dry run and an import", async () => {
    const root = projectRoot();
    const h = richHome();
    const scanned = [h, join(root, ".mcp.json"), join(root, ".claude")];
    const before = fingerprint(...scanned);
    expect(Object.keys(before).length).toBeGreaterThan(20);
    await run(root, h, ["import", "--dry-run"]);
    await run(root, h, ["import"]);
    await run(root, h, ["import"]);
    expect(fingerprint(...scanned)).toEqual(before);
  });

  it("the dry run writes nothing: no store row, no file and no state folder", async () => {
    const root = projectRoot();
    const h = richHome();
    const before = fingerprint(root);
    const r = await run(root, h, ["import", "--dry-run"]);
    expect(r.out.at(-1)).toMatch(/^dry run: \d+ found, nothing stored/);
    expect(existsSync(join(root, "state"))).toBe(false);
    expect(fingerprint(root)).toEqual(before);
  });
});

describe("plugins import: pointers are updated, never added again", () => {
  it("editing a SKILL.md and importing again leaves one row for its source and path, with the new SHA-256, and prints updated skill", async () => {
    const root = codeRoot();
    const h = home();
    await run(root, h, ["import", "--kind", "skill"]);
    const path = join(h, ".claude", "skills", "review-helper", "SKILL.md");
    const first = (await rows(root)).skills.find((x) => x.path === path)!;
    write(path, `${SKILL_TEXT}\nOne more line.\n`);
    const r = await run(root, h, ["import", "--kind", "skill"]);
    expect(r.out.find((l) => l.startsWith("updated skill review-helper"))).toBeDefined();
    expect(r.out).toContain("already added skill deploy from codex");
    const same = (await rows(root)).skills.filter((x) => x.source === "claude" && x.path === path);
    expect(same).toEqual([expect.objectContaining({ id: first.id, created_at: first.created_at, sha256: createHash("sha256").update(`${SKILL_TEXT}\nOne more line.\n`).digest("hex") })]);
  });

  it("an MCP entry whose hash changed in its file is pending again on the next import, under the same row", async () => {
    const root = codeRoot();
    const h = home();
    await run(root, h, ["import", "--kind", "mcp_server", "--source", "claude"]);
    const before = (await rows(root)).entries.find((e) => e.name === "docs")!;
    const changed = { ...CLAUDE_JSON, mcpServers: { ...CLAUDE_JSON.mcpServers, docs: { ...CLAUDE_JSON.mcpServers.docs, args: ["-y", "docs-server@2"] } } };
    write(join(h, ".claude.json"), JSON.stringify(changed));
    const r = await run(root, h, ["import", "--kind", "mcp_server", "--source", "claude"]);
    expect(r.out).toContain("updated mcp_server docs from claude: changed, pending again");
    const after = (await rows(root)).entries.filter((e) => e.source_key === "docs");
    expect(after).toEqual([expect.objectContaining({ id: before.id, status: "pending", description_hash: descriptionHash(serverDescriptor("claude", "docs", changed.mcpServers.docs)) })]);
    expect(after[0]!.description_hash).not.toBe(before.description_hash);
  });
});

describe("plugins import: commands are never listed as skills", () => {
  it("the capability list (capabilities-api.ts) and readSkillRefs (capabilities.ts) list only kind skill rows", async () => {
    const dir = temp("sf-import-kinds-");
    write(join(dir, "skills", "real", "SKILL.md"), "---\ndescription: A real skill.\n---\n");
    write(join(dir, "commands", "ship.md"), "---\ndescription: A command.\n---\n");
    const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
    const { store } = await newStore(new FakeClock());
    const refs = new SkillRefsStore(storeSql(store), () => "2026-11-16T09:00:00.000Z");
    const skill = { kind: "skill" as const, source: "claude", name: "real", path: join(dir, "skills", "real", "SKILL.md") };
    const command = { kind: "command" as const, source: "claude-command", name: "ship", path: join(dir, "commands", "ship.md") };
    expect(await refs.insert({ ...skill, sha256: sha(skill.path) }, ME)).toBe("stored");
    expect(await refs.insert({ ...command, sha256: sha(command.path) }, ME)).toBe("stored");
    const caps = await capabilityRows({ store, scanner: cleanScanner }, { file: {}, layers: { defaults: {}, projects: {} } }, { skill_folders: [], tools: [], providers: [] });
    expect(caps.filter((c) => c.kind === "skill").map((c) => [c.name, c.imported?.source])).toEqual([["real", "claude"]]);
    const read = await readSkillRefs([{ ...skill, sha256: sha(skill.path) }, { ...command, sha256: sha(command.path) }]);
    expect(read.map((r) => r.name)).toEqual(["real"]);
  });
});afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
