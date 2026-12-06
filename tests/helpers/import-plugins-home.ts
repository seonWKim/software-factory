import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import pluginsCommand from "../../src/cli/handlers/plugins/plugins.command.js";
import { buildCliWiring } from "../../src/cli-wiring.js";
import { Plugins } from "../../src/plugin-set.js";
import { loadConfig } from "../../src/load-config.js";
import { storeSql } from "../../src/impl/store/sql/store-sql.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
// `factory plugins import` (design 11-plugin-import): scans the user-level Claude Code and Codex configs in a
// temporary HOME, stores MCP servers as pending pack entries with env key names only, and skill references.

export const SENTINEL = "SENTINEL-env-value-7f3a9c";
export const SKILL_TEXT = "# Review helper\n\nReview the diff carefully.\n";
export const REPO_ROOT = join(import.meta.dirname, "../..");
export const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;

export const ME = "local:me@example.com";
export const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

export function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export const CLAUDE_JSON = {
  numStartups: 3,
  mcpServers: {
    docs: { type: "stdio", command: "npx", args: ["-y", "docs-server"], env: { DOCS_TOKEN: SENTINEL, DOCS_URL: SENTINEL } },
    remote: { type: "http", url: `https://mcp.example.com/mcp?key=${SENTINEL}`, headers: { Authorization: `Bearer ${SENTINEL}` } },
  },
  // Project scope is out of scope: never read.
  projects: { "/some/repo": { mcpServers: { local: { command: "local", env: { LOCAL_KEY: SENTINEL } } } } },
};

export const CODEX_TOML = `# Codex user config
model = "o3"

[mcp_servers.search]
command = "uvx"
args = [
  "search-mcp", # the server
  "--stdio",
]
env = { SEARCH_API_KEY = "${SENTINEL}" }

[mcp_servers.notes]
command = 'notes'

[mcp_servers.notes.env]
NOTES_TOKEN = "${SENTINEL}"
`;

/** A HOME with a Claude Code and a Codex user config, each with one skill and env values set to the sentinel. */
export function home(o: { claude?: string | null; codex?: string | null } = {}): string {
  const h = temp("sf-import-home-");
  if (o.claude !== null) write(join(h, ".claude.json"), o.claude ?? JSON.stringify(CLAUDE_JSON, null, 2));
  if (o.codex !== null) write(join(h, ".codex", "config.toml"), o.codex ?? CODEX_TOML);
  write(join(h, ".claude", "skills", "review-helper", "SKILL.md"), SKILL_TEXT);
  write(join(h, ".codex", "skills", "deploy", "SKILL.md"), "# Deploy\n");
  return h;
}

/** A code root with the checked-in config on SQLite and its state dir under it (not created until a write). */
export function codeRoot(): string {
  const root = temp("sf-import-code-");
  for (const p of ["triage", "implement", "review"]) write(join(root, "prompts", `${p}.md`), `${p} base\n`);
  const file = { ...REAL, store: { type: "sqlite" }, plugins: { ...(REAL.plugins as object), awake: "none" }, repo: { ...(REAL.repo as object), path: root }, state_dir: "state", worktrees_dir: "wt" };
  write(join(root, "factory.config.json"), JSON.stringify(file));
  write(join(root, "secrets", ".env"), "GITHUB_TOKEN=gh\n");
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(root, "secrets", ".env"));
  return root;
}

/** Runs the command with HOME set to `h`; returns its exit code and every stdout and stderr line. */
export async function run(root: string, h: string, args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  vi.stubEnv("HOME", h);
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void err.push(a.join(" ")));
  try {
    const code = await pluginsCommand.run(args, { name: "plugins", usage: "", wiring: buildCliWiring(), load: () => loadConfig(root) });
    return { code, out, err };
  } finally {
    vi.mocked(console.log).mockRestore();
    vi.mocked(console.error).mockRestore();
    vi.mocked(console.warn).mockRestore();
  }
}

export async function rows(root: string): Promise<{ entries: Record<string, unknown>[]; skills: Record<string, unknown>[] }> {
  const p = new Plugins(await loadConfig(root));
  const store = await p.store(await p.secrets(), new FakeClock());
  try {
    const db = storeSql(store);
    return {
      entries: await db.all("SELECT * FROM ext_packs_entries ORDER BY kind, name"),
      skills: await db.all("SELECT * FROM ext_skill_refs ORDER BY source, name"),
    };
  } finally {
    await store.close();
  }
}

export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}
