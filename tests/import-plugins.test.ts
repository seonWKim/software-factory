import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import pluginsCommand from "../src/cli/handlers/plugins/plugins.command.js";
import { loadConfig } from "../src/load-config.js";
import { cliUserConfig } from "../src/shared/cli-user-config.js";
import { cliIdentity } from "../src/shared/cli-identity.js";
import { cliEnvironment } from "../src/cli/support.js";
import { scanUserConfigs } from "../src/import/scan.js";
import { serverDescriptor } from "../src/import/mcp-servers.js";
import { descriptionHash } from "../src/packs/pack-entries.store.js";
// `factory plugins import` (design 11-plugin-import): scans the user-level Claude Code and Codex configs in a
// temporary HOME, stores MCP servers as pending pack entries with env key names only, and skill references.
import { SENTINEL, SKILL_TEXT, temp, CLAUDE_JSON, home, codeRoot, run, rows, filesUnder } from "./helpers/import-plugins-home.js";

describe("plugins import: dry run", () => {
  it("lists each skill and MCP server with its kind, name and source, and writes nothing", async () => {
    const root = codeRoot();
    const before = filesUnder(root);
    const r = await run(root, home(), ["import", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual([
      "found skill review-helper from claude",
      "found mcp_server docs from claude",
      "found mcp_server remote from claude",
      "found skill deploy from codex",
      "found mcp_server notes from codex",
      "found mcp_server search from codex",
      expect.stringMatching(/^dry run: 6 found, nothing stored/),
    ]);
    expect(existsSync(join(root, "state"))).toBe(false);
    expect(filesUnder(root)).toEqual(before);
  });
});

describe("plugins import: storing", () => {
  it("stores each item once: the second run reports them as already added and stores nothing new", async () => {
    const root = codeRoot();
    const h = home();
    const first = await run(root, h, ["import"]);
    expect(first.err).toEqual([]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("stored mcp_server docs from claude as pending");
    expect(first.out).toContain("stored mcp_server search from codex as pending");
    expect(first.out.find((l) => l.startsWith("stored skill review-helper from claude"))).toBeDefined();
    const once = await rows(root);
    const second = await run(root, h, ["import"]);
    expect(second.code).toBe(0);
    expect(second.out).toContain("already added skill review-helper from claude");
    expect(second.out).toContain("already added mcp_server docs from claude");
    expect(second.out.filter((l) => l.startsWith("stored "))).toEqual([]);
    expect(await rows(root)).toEqual(once);
  });

  it("stores an MCP server as a pending pointer: its source file, key and the SHA-256 of its allow-listed descriptor, no copy", async () => {
    const root = codeRoot();
    const h = home();
    expect((await run(root, h, ["import", "--kind", "mcp_server"])).code).toBe(0);
    const { entries } = await rows(root);
    const claude = join(h, ".claude.json");
    const codex = join(h, ".codex", "config.toml");
    expect(entries.map((e) => [e.kind, e.name, e.status, e.source, e.source_file, e.source_key, e.descriptor])).toEqual([
      ["mcp_server", "docs", "pending", "claude", claude, "docs", null],
      ["mcp_server", "notes", "pending", "codex", codex, "notes", null],
      ["mcp_server", "remote", "pending", "claude", claude, "remote", null],
      ["mcp_server", "search", "pending", "codex", codex, "search", null],
    ]);
    const docs = serverDescriptor("claude", "docs", CLAUDE_JSON.mcpServers.docs);
    expect(docs).toMatchObject({ name: "docs", source: "claude", command: "npx", env_keys: ["DOCS_TOKEN", "DOCS_URL"] });
    expect(docs).not.toHaveProperty("env");
    expect(entries[0]!.description_hash).toBe(descriptionHash(docs));
    // No copy of the command, args, env key names or URL is stored.
    const text = JSON.stringify(entries);
    for (const copy of ["npx", "docs-server", "DOCS_TOKEN", "uvx", "mcp.example.com", "Authorization"]) expect(text).not.toContain(copy);
    expect(entries.every((e) => e.credential_name === null && e.module_hash === null)).toBe(true);
  });

  it("the sentinel env value of each format appears in no stdout, stderr, store row or written file", async () => {
    const root = codeRoot();
    const h = home();
    const lines: string[] = [];
    for (const args of [["import", "--dry-run"], ["import"], ["import"], ["import", "--source", "codex"]]) {
      const r = await run(root, h, args);
      lines.push(...r.out, ...r.err);
    }
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain(SENTINEL);
    const { entries, skills } = await rows(root);
    expect(entries.map((e) => e.name)).toEqual(expect.arrayContaining(["docs", "notes", "remote", "search"]));
    expect(JSON.stringify([entries, skills])).not.toContain(SENTINEL);
    const written = filesUnder(join(root, "state"));
    expect(written.length).toBeGreaterThan(0);
    for (const f of written) expect(readFileSync(f).includes(SENTINEL), f).toBe(false);
  });

  it("stores one skill reference: source, name, path and SHA-256, never the file's text", async () => {
    const root = codeRoot();
    const h = home();
    expect((await run(root, h, ["import", "--kind", "skill", "--source", "claude"])).code).toBe(0);
    const { entries, skills } = await rows(root);
    expect(entries).toEqual([]);
    const path = join(h, ".claude", "skills", "review-helper", "SKILL.md");
    expect(skills).toEqual([
      expect.objectContaining({ source: "claude", kind: "skill", name: "review-helper", path, sha256: createHash("sha256").update(SKILL_TEXT).digest("hex") }),
    ]);
    expect(JSON.stringify(skills)).not.toContain("Review the diff");
  });
});

describe("plugins import: through plugins.import", () => {
  /** The declared capability, its run spied on, and the items each call named. */
  async function spied() {
    const { REGISTRY } = await import("../src/api/index.js");
    const cap = REGISTRY.capabilities.find((c) => c.id === "plugins.import")!;
    const calls: { kind: string; source: string; name: string }[][] = [];
    const real = cap.run;
    vi.spyOn(cap, "run").mockImplementation(async (c, input) => {
      calls.push((input as { items: { kind: string; source: string; name: string }[] }).items);
      return real(c, input);
    });
    return calls;
  }

  it("stores the page's sources and kinds through the capability in process, as the CLI identity, with the CLI's lines and exit code", async () => {
    const calls = await spied();
    const root = codeRoot();
    const r = await run(root, home(), ["import"]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(calls.flat().map((i) => `${i.kind} ${i.source} ${i.name}`).sort()).toEqual([
      "mcp_server claude docs", "mcp_server claude remote", "mcp_server codex notes", "mcp_server codex search", "skill claude review-helper", "skill codex deploy",
    ]);
    // The CLI's own lines, in the scan's order: a skill keeps its sha256 prefix.
    expect(r.out).toEqual([
      expect.stringMatching(/^stored skill review-helper from claude \(sha256 [0-9a-f]{12}\)$/),
      "stored mcp_server docs from claude as pending",
      "stored mcp_server remote from claude as pending",
      expect.stringMatching(/^stored skill deploy from codex \(sha256 [0-9a-f]{12}\)$/),
      "stored mcp_server notes from codex as pending",
      "stored mcp_server search from codex as pending",
    ]);
    const { entries, skills } = await rows(root);
    const loaded = await loadConfig(root);
    const me = cliIdentity(cliUserConfig(loaded.file), await cliEnvironment(loaded.root)).user;
    expect([...entries, ...skills].map((x) => x.added_by)).toEqual(Array(6).fill(me));
  });

  it("matches each result to its item by position, so a name the output withholds still gets the CLI's line", async () => {
    const { REGISTRY } = await import("../src/api/index.js");
    const cap = REGISTRY.capabilities.find((c) => c.id === "plugins.import")!;
    const real = cap.run;
    vi.spyOn(cap, "run").mockImplementation(async (c, input) => {
      const r = (await real(c, input)) as { results: { name: string }[] };
      return { ...r, results: r.results.map((x) => ({ ...x, name: "[withheld]" })) };
    });
    const r = await run(codeRoot(), home(), ["import"]);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("stored mcp_server docs from claude as pending");
    expect(r.out.find((l) => l.startsWith("stored skill review-helper from claude (sha256 "))).toBeDefined();
  });

  it("--source and --from stay in the CLI: the capability is not called", async () => {
    const calls = await spied();
    const root = codeRoot();
    expect((await run(root, home(), ["import", "--source", "claude"])).code).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("plugins import: filters", () => {
  it("--kind limits the scan to its kind and --source to its source", async () => {
    const h = home();
    const names = async (args: string[]) => (await run(codeRoot(), h, ["import", "--dry-run", ...args])).out.filter((l) => l.startsWith("found "));
    expect(await names(["--kind", "skill"])).toEqual(["found skill review-helper from claude", "found skill deploy from codex"]);
    expect(await names(["--kind=mcp_server", "--source=codex"])).toEqual(["found mcp_server notes from codex", "found mcp_server search from codex"]);
    expect(await names(["--source", "claude", "--kind", "all"])).toEqual([
      "found skill review-helper from claude", "found mcp_server docs from claude", "found mcp_server remote from claude",
    ]);
  });

  it("refuses an unknown kind, source or flag with the usage and exit 1", async () => {
    const h = home();
    for (const args of [["import", "--kind", "tool"], ["import", "--source", "cursor"], ["import", "--from"], ["import", "--force"], ["export"]]) {
      const r = await run(codeRoot(), h, args);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err.join("\n")).toMatch(/usage: npm run factory -- plugins import/);
    }
  });
});

describe("plugins import: missing and malformed configs", () => {
  it("a missing config finds nothing from it and exits 0", async () => {
    const h = temp("sf-import-empty-");
    const r = await run(codeRoot(), h, ["import", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.err).toEqual([]);
    expect(r.out.filter((l) => l.startsWith("found "))).toEqual([]);
    const s = await scanUserConfigs({ home: h, sources: ["claude", "codex"], kinds: ["skill", "mcp_server"] });
    expect(s).toEqual({ found: [], errors: [] });
  });

  it("a config that does not parse stops that source with an error naming the file, and nothing is stored from it", async () => {
    for (const [bad, source, file] of [
      [{ codex: `[mcp_servers.search\ncommand = "${SENTINEL}"\n` }, "codex", join(".codex", "config.toml")],
      [{ claude: `{"mcpServers": {"docs": {"env": {"K": "${SENTINEL}"}}` }, "claude", ".claude.json"],
    ] as const) {
      const root = codeRoot();
      const h = home(bad);
      const r = await run(root, h, ["import"]);
      expect(r.code).toBe(1);
      expect(r.err).toEqual([expect.stringContaining(join(h, file))]);
      for (const line of [...r.out, ...r.err]) expect(line).not.toContain(SENTINEL);
      expect(r.out.some((l) => l.includes(`from ${source}`))).toBe(false);
      const { entries, skills } = await rows(root);
      expect([...entries, ...skills].some((e) => e.source === source || String(e.descriptor ?? "").includes(`"source":"${source}"`))).toBe(false);
      expect(entries.length + skills.length).toBeGreaterThan(0);
    }
  });
});afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
