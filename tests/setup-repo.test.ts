// Setup step 1 asks which GitHub repository the factory works on: the origin remote is the default, the answer is
// validated, and it is written as repo.owner and repo.name through the same -/+ diff as the plugin choices.

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultsAsk, terminalAsk } from "../src/cli/handlers/setup/ask.js";
import { configDiffLines, currentRepo, editConfigText, parseGithubRepo, parseRepoAnswer, repoChanges } from "../src/cli/handlers/setup/config-edit.js";
import { type GuidedState, SETUP_STEPS } from "../src/cli/handlers/setup/guided.js";
import { gitOriginUrl } from "../src/cli/support.js";
import { loadConfig } from "../src/load-config.js";
import { buildCliWiring } from "../src/cli-wiring.js";
import { type SetupIo, runStep } from "../src/cli/handlers/setup/step.js";
import { tempDir } from "./helpers/temp-dir.js";

const REPO_ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A throwaway root holding the real config (repo named in the file), optionally with a git origin. */
async function state(origin: string | null): Promise<GuidedState> {
  const dir = tempDir("sf-setup-repo-");
  mkdirSync(join(dir, "prompts"));
  for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
  copyFileSync(join(REPO_ROOT, ".env.example"), join(dir, ".env.example"));
  const config = { ...REAL, repo: { ...(REAL.repo as object), owner: "fileowner", name: "filerepo" }, store: { type: "sqlite" }, state_dir: "state", worktrees_dir: "wt" };
  writeFileSync(join(dir, "factory.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  if (origin !== null) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
  }
  const secretsFile = join(tempDir("sf-setup-repo-cfg-"), "software-factory", ".env");
  mkdirSync(join(secretsFile, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(secretsFile, "# nothing yet\n", { mode: 0o600 });
  vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", secretsFile);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  const load = () => loadConfig(dir, { platform: "linux" });
  const loaded = await load();
  return { loaded, github: true, rotate: [], ctx: { name: "setup", usage: "", wiring: buildCliWiring(), load } };
}

function terminal(answers: string[]) {
  const out: string[] = [];
  const print = (line: string) => out.push(...line.split("\n"));
  const io: SetupIo = {
    ask: terminalAsk(async (prompt) => {
      if (answers.length === 0) throw new Error(`unexpected question: ${prompt}`);
      const a = answers.shift()!;
      out.push(`${prompt}${a}`);
      return a;
    }, print),
    secret: async (p) => {
      throw new Error(`secret read: ${p}`);
    },
    print,
  };
  return { io, out };
}

const plugins = SETUP_STEPS.find((s) => s.name === "plugins")!;

describe("parsing the repository", () => {
  it("reads GitHub https and ssh remotes, with or without .git; others and none give null", () => {
    const want = { owner: "acme", name: "app.v2" };
    for (const u of ["https://github.com/acme/app.v2.git", "https://github.com/acme/app.v2", "git@github.com:acme/app.v2.git", "ssh://git@github.com/acme/app.v2"]) {
      expect(parseGithubRepo(u), u).toEqual(want);
    }
    for (const u of ["https://gitlab.com/acme/app.git", "git@bitbucket.org:acme/app.git", "", null]) expect(parseGithubRepo(u), String(u)).toBeNull();
  });

  it("an answer needs two non-empty names of GitHub's characters", () => {
    expect(parseRepoAnswer(" acme/app ")).toEqual({ owner: "acme", name: "app" });
    for (const a of ["", "acme", "acme/", "/app", "a/b/c", "a b/c", "ac_me/app", "acme/..", "acme/ap$p"]) expect(parseRepoAnswer(a), a).toBeNull();
  });

  it("gitOriginUrl reads the origin remote, null with none", async () => {
    expect(await gitOriginUrl((await state("git@github.com:acme/app.git")).loaded.root)).toBe("git@github.com:acme/app.git");
    expect(await gitOriginUrl(tempDir("sf-no-git-"))).toBeNull();
  });
});

describe("the nested diff and write", () => {
  it("changes only repo.owner and repo.name, and the diff shows them as -/+", () => {
    const text = readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8");
    const raw = JSON.parse(text);
    expect(currentRepo(raw)).toEqual({ owner: "seonWKim", name: "software-factory" });
    const changes = repoChanges(raw, { owner: "acme", name: "software-factory" });
    expect([...changes.keys()]).toEqual(["repo.owner"]);
    const all = repoChanges(raw, { owner: "acme", name: "app" });
    expect(configDiffLines(raw, all)).toEqual(['- "repo.owner": "seonWKim"', '+ "repo.owner": "acme"', '- "repo.name": "software-factory"', '+ "repo.name": "app"']);
    const edited = editConfigText(text, all);
    const a = text.split("\n");
    const b = edited.split("\n");
    expect(a.filter((l) => !b.includes(l)).every((l) => l.includes("seonWKim"))).toBe(true);
    expect(b.length).toBe(a.length);
    expect(JSON.parse(edited).repo).toEqual({ ...raw.repo, owner: "acme", name: "app" });
  });
});

describe("the Plugins step", () => {
  it("defaults to the origin, asks again on a bad answer, writes after a yes, and later steps read it", async () => {
    const s = await state("git@github.com:acme/app.git");
    // GitHub y; repo "oops" (refused), then Enter (the default); Slack n; Write y.
    const { io, out } = terminal(["y", "oops", "", "n", "y"]);
    const r = await runStep(2, plugins, s, io);
    expect(r.ok).toBe(true);
    const repoQ = out.findIndex((l) => l.includes("GitHub repository the factory works on (owner/name)"));
    expect(out[repoQ - 1]).toContain("Sync with GitHub");
    expect(out.join("\n")).toContain("not owner/name");
    expect(out.join("\n")).toContain('- "repo.owner": "fileowner"');
    expect(out.join("\n")).toContain('+ "repo.name": "app"');
    expect(s.loaded.config.repo).toMatchObject({ owner: "acme", name: "app" });
    expect(JSON.parse(readFileSync(s.loaded.configFile, "utf8")).repo).toMatchObject({ owner: "acme", name: "app", path: "." });
  });

  it("a declined diff leaves the file as it is and the line says the GitHub steps use the file's repo", async () => {
    const s = await state("https://github.com/acme/app");
    const before = readFileSync(s.loaded.configFile, "utf8");
    const { io, out } = terminal(["y", "", "n", "n"]);
    await runStep(2, plugins, s, io);
    expect(readFileSync(s.loaded.configFile, "utf8")).toBe(before);
    expect(s.loaded.config.repo.owner).toBe("fileowner");
    expect(out.join("\n")).toContain("the GitHub steps use fileowner/filerepo");
  });

  it("with no GitHub origin the default is the file's repo; --yes takes it without reading the terminal", async () => {
    const s = await state("https://gitlab.com/acme/app.git");
    const out: string[] = [];
    const io: SetupIo = {
      ask: defaultsAsk((l) => out.push(l)),
      secret: async () => {
        throw new Error("read a secret");
      },
      print: (l) => out.push(l),
    };
    await runStep(2, plugins, s, io);
    expect(out).toContain("   GitHub repository the factory works on (owner/name) fileowner/filerepo");
  });

  it("GitHub off asks no repo question", async () => {
    const s = await state("git@github.com:acme/app.git");
    const { io, out } = terminal(["n", "n", "n"]);
    await runStep(2, plugins, s, io);
    expect(out.join("\n")).not.toContain("owner/name");
  });
});
