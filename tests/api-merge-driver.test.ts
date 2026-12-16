// The `regen-api` merge driver (design 05-dependencies): .gitattributes names it, setup writes its git config, and
// scripts/regen-generated.sh regenerates a conflicted generated file from the merged sources. The driver runs in a
// throwaway local repository whose `npm run gen:api` is a tiny generator, so no network and no real sources are needed.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MERGE_DRIVER, ensureMergeDriver } from "../src/cli/handlers/setup/merge-driver.js";
import { tempDir } from "./helpers/temp-dir.js";

const REPO = join(import.meta.dirname, "..");

describe(".gitattributes", () => {
  it("sets merge=regen-api on both generated API files and keeps linguist-generated", () => {
    const lines = readFileSync(join(REPO, ".gitattributes"), "utf8").split("\n");
    for (const file of ["docs/api/openapi.json", "web/src/api/generated.ts"]) {
      const attrs = lines.find((l) => l.startsWith(`${file} `))?.split(/\s+/).slice(1);
      expect(attrs, file).toContain("linguist-generated");
      expect(attrs, file).toContain("merge=regen-api");
    }
  });
});

const run = (cwd: string, cmd: string, args: string[]) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function newRepo(): string {
  const dir = tempDir("sf-merge-driver-", { real: true });
  run(dir, "git", ["init", "-q", "-b", "main"]);
  for (const [k, v] of Object.entries({ "user.email": "t@example.com", "user.name": "t", "commit.gpgsign": "false" })) run(dir, "git", ["config", k, v]);
  return dir;
}

describe("setup: the merge driver's git config", () => {
  it("writes the driver once, and a second run changes nothing", async () => {
    const dir = newRepo();
    expect(await ensureMergeDriver(dir)).toBe(true);
    expect(run(dir, "git", ["config", "--local", `merge.${MERGE_DRIVER.name}.driver`]).trim()).toBe(MERGE_DRIVER.command);
    const before = readFileSync(join(dir, ".git", "config"), "utf8");
    expect(await ensureMergeDriver(dir)).toBe(false);
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).toBe(before);
  });
});

/** A repository where a.txt and b.txt are the sources and out/gen.txt (one line, so both sides conflict) is generated from them. */
async function generatedRepo(): Promise<string> {
  const dir = newRepo();
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "out"));
  copyFileSync(join(REPO, "scripts", "regen-generated.sh"), join(dir, "scripts", "regen-generated.sh"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "gen:api": "node scripts/gen.mjs" } }));
  writeFileSync(
    join(dir, "scripts", "gen.mjs"),
    'import { readFileSync, writeFileSync } from "node:fs";\n' +
      "const r = (f) => readFileSync(`src/${f}`, 'utf8').trim();\n" +
      "writeFileSync('out/gen.txt', `a=${r('a.txt')} b=${r('b.txt')}\\n`);\n",
  );
  writeFileSync(join(dir, ".gitattributes"), "out/gen.txt merge=regen-api\n");
  writeFileSync(join(dir, "src", "a.txt"), "1\n");
  writeFileSync(join(dir, "src", "b.txt"), "1\n");
  run(dir, "node", ["scripts/gen.mjs"]);
  run(dir, "git", ["add", "."]);
  run(dir, "git", ["commit", "-qm", "base"]);
  await ensureMergeDriver(dir);
  return dir;
}

/** Commits a change to one source and regenerates, as an item does. */
function change(dir: string, source: string, value: string): void {
  writeFileSync(join(dir, "src", source), `${value}\n`);
  run(dir, "node", ["scripts/gen.mjs"]);
  run(dir, "git", ["commit", "-qam", `${source}=${value}`]);
}

function merge(dir: string): { ok: boolean } {
  try {
    run(dir, "git", ["merge", "--no-edit", "side"]);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

describe("scripts/regen-generated.sh", () => {
  it("regenerates a conflicted generated file whose sources merge cleanly: the merge has no conflict and equals gen:api", async () => {
    const dir = await generatedRepo();
    run(dir, "git", ["checkout", "-q", "-b", "side"]);
    change(dir, "a.txt", "2");
    run(dir, "git", ["checkout", "-q", "main"]);
    change(dir, "b.txt", "3");

    expect(merge(dir).ok).toBe(true);
    expect(readFileSync(join(dir, "out", "gen.txt"), "utf8")).toBe("a=2 b=3\n");
    run(dir, "node", ["scripts/gen.mjs"]);
    expect(run(dir, "git", ["status", "--porcelain", "--untracked-files=no"])).toBe("");
  });

  it("exits non-zero when the sources conflict, so the conflict stays", async () => {
    const dir = await generatedRepo();
    run(dir, "git", ["checkout", "-q", "-b", "side"]);
    change(dir, "a.txt", "2");
    run(dir, "git", ["checkout", "-q", "main"]);
    change(dir, "a.txt", "3");

    expect(merge(dir).ok).toBe(false);
    expect(run(dir, "git", ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean)).toEqual(
      expect.arrayContaining(["src/a.txt", "out/gen.txt"]),
    );
  });

  it("run by hand outside a merge it exits non-zero", () => {
    const dir = newRepo();
    expect(() => run(dir, "sh", [join(REPO, "scripts", "regen-generated.sh"), "o", "a", "b", "out/gen.txt"])).toThrow();
  });
});
