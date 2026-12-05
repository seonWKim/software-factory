import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/load-config.js";
import { settingsLayers } from "../src/core/settings.js"; import { settingValues } from "../src/shared/settings-values.js";

/** The global diff limits a config with these top-level keys gives (settingsLayers checks them). */
function diffLimits(raw: Record<string, unknown>) {
  const s = settingValues("o/n", settingsLayers(raw, "o/n"));
  return { max_diff_lines: s.max_diff_lines, max_diff_files: s.max_diff_files };
}
import { DIFF_LIMIT_DEFAULTS, floorHits, generatedFromCheckAttr } from "../src/shared/diff-gate.js"; import { diffStat, overSizeLimit, requiredTier, sizeDetail } from "../src/shared/diff-gate.js";
import { diffGates } from "../src/shared/pre-push.js";

const limits = { max_diff_lines: 1500, max_diff_files: 40 };
/** numstat -z text for plain entries [added, deleted, path]. */
const z = (...entries: [number | "-", number | "-", string][]) => entries.map(([a, d, p]) => `${a}\t${d}\t${p}\0`).join("");
/** numstat -z text for a rename. */
const renamed = (a: number, d: number, from: string, to: string) => `${a}\t${d}\t\0${from}\0${to}\0`;
const files = (n: number) => Array.from({ length: n }, (_, i): [number, number, string] => [1, 0, `src/f${i}.ts`]);

describe("diffStat (pure)", () => {
  it("adds added plus deleted lines and counts files", () => {
    expect(diffStat(z([10, 2, "a.ts"], [0, 5, "b.ts"]))).toEqual({ lines: 17, files: 2, paths: ["a.ts", "b.ts"], generated: [] });
    expect(diffStat("")).toEqual({ lines: 0, files: 0, paths: [], generated: [] });
  });

  it("a binary file counts as one changed file and zero lines", () => {
    expect(diffStat(z(["-", "-", "img.png"], [3, 1, "a.ts"]))).toEqual({ lines: 4, files: 2, paths: ["a.ts", "img.png"], generated: [] });
  });

  it("a rename is one file with both its old and new path", () => {
    const s = diffStat(renamed(1, 1, "src/old.ts", "src/impl/broker/new.ts") + z([2, 0, "x.ts"]));
    expect(s).toEqual({ lines: 4, files: 2, paths: ["src/impl/broker/new.ts", "src/old.ts", "x.ts"], generated: [] });
  });

  it("rejects text that is not numstat output", () => {
    expect(() => diffStat("garbage\0")).toThrow(/numstat/);
    expect(() => diffStat("1\t1\t\0only-old\0")).toThrow(/rename/);
  });
});

describe("size limit (pure)", () => {
  it("exactly max_diff_lines passes and one more line fails", () => {
    expect(overSizeLimit(diffStat(z([1000, 500, "a.ts"])), limits)).toBe(false);
    expect(overSizeLimit(diffStat(z([1000, 501, "a.ts"])), limits)).toBe(true);
  });

  it("exactly max_diff_files passes and 41 files fails", () => {
    expect(overSizeLimit(diffStat(z(...files(40))), limits)).toBe(false);
    expect(overSizeLimit(diffStat(z(...files(41))), limits)).toBe(true);
  });

  it("41 binary files fail on the file count alone", () => {
    const bins = Array.from({ length: 41 }, (_, i): ["-", "-", string] => ["-", "-", `b${i}.png`]);
    const s = diffStat(z(...bins));
    expect(s.lines).toBe(0);
    expect(overSizeLimit(s, limits)).toBe(true);
  });

  it("the detail names the line count, file count and both limits", () => {
    const d = sizeDetail({ lines: 1501, files: 3 }, limits);
    expect(d).toContain("1501 lines");
    expect(d).toContain("max_diff_lines = 1500");
    expect(d).toContain("3 files");
    expect(d).toContain("max_diff_files = 40");
  });
});

describe("generated files and the size gate (pure)", () => {
  const gate = { max_diff_lines: 5000, max_diff_files: 80 };
  const diff = z([4000, 0, "src/hand.ts"], [3000, 0, "docs/api/openapi.json"]);

  it("4000 hand-written lines plus 3000 lines in a generated file pass the 5000-line gate", () => {
    const s = diffStat(diff, new Set(["docs/api/openapi.json"]));
    expect(s).toEqual({ lines: 4000, files: 1, paths: ["docs/api/openapi.json", "src/hand.ts"], generated: ["docs/api/openapi.json"] });
    expect(overSizeLimit(s, gate)).toBe(false);
  });

  it("the same diff with the 3000 lines in a file that is not generated fails", () => {
    const s = diffStat(diff, new Set(["web/src/api/generated.ts"]));
    expect(s).toMatchObject({ lines: 7000, files: 2, generated: [] });
    expect(overSizeLimit(s, gate)).toBe(true);
  });

  it("a generated file adds no file to the count, and a rename into one is left out by its new path", () => {
    const many = z(...files(80), [10, 0, "gen.ts"]);
    expect(overSizeLimit(diffStat(many), gate)).toBe(true);
    expect(overSizeLimit(diffStat(many, new Set(["gen.ts"])), gate)).toBe(false);
    const r = diffStat(renamed(5, 5, "old.ts", "gen.ts"), new Set(["gen.ts"]));
    expect(r).toEqual({ lines: 0, files: 0, paths: ["gen.ts", "old.ts"], generated: ["gen.ts"] });
  });

  it("the detail lists the generated files left out", () => {
    const d = sizeDetail({ lines: 5001, files: 2, generated: ["docs/api/openapi.json", "web/src/api/generated.ts"] }, gate);
    expect(d).toContain("5001 lines");
    expect(d).toContain("not counting 2 generated files (docs/api/openapi.json, web/src/api/generated.ts)");
    expect(sizeDetail({ lines: 5001, files: 2, generated: [] }, gate)).not.toContain("generated");
  });

  it("reads `git check-attr -z` output: set or true is generated, anything else is not", () => {
    const out = ["a.json", "linguist-generated", "set", "b.ts", "linguist-generated", "unspecified", "c.ts", "linguist-generated", "true",
      "d.ts", "linguist-generated", "unset", "e.ts", "linguist-generated", "false", ""].join("\0");
    expect([...generatedFromCheckAttr(out)]).toEqual(["a.json", "c.ts"]);
  });
});

describe("the repo's generated marks", () => {
  it("marks docs/api/openapi.json and web/src/api/generated.ts linguist-generated in .gitattributes", () => {
    const root = new URL("..", import.meta.url).pathname;
    expect(readFileSync(`${root}.gitattributes`, "utf8")).toMatch(/^docs\/api\/openapi\.json .*linguist-generated/m);
    const out = execFileSync("git", ["check-attr", "-z", "linguist-generated", "--", "docs/api/openapi.json", "web/src/api/generated.ts", "src/shared/diff-gate.ts"], {
      cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    expect([...generatedFromCheckAttr(out)]).toEqual(["docs/api/openapi.json", "web/src/api/generated.ts"]);
  });
});

describe("floor check (pure)", () => {
  const floors = [
    { prefix: "src/core/", tier: 3 as const },
    { prefix: "src/impl/broker/", tier: 4 as const },
    { prefix: "factory.config.json", tier: 3 as const },
  ];

  it("returns each changed floor path above the item's tier with the tier it needs", () => {
    const hits = floorHits(["src/impl/broker/x.ts", "README.md", "src/core/worker.ts"], floors, 2);
    expect(hits).toEqual([
      { path: "src/core/worker.ts", tier: 3 },
      { path: "src/impl/broker/x.ts", tier: 4 },
    ]);
    expect(requiredTier(hits)).toBe(4);
  });

  it("passes floor paths at or below the item's tier, and paths under no floor", () => {
    expect(floorHits(["src/core/worker.ts", "factory.config.json"], floors, 3)).toEqual([]);
    expect(floorHits(["src/coreX/a.ts", "docs/x.md"], floors, 1)).toEqual([]);
    expect(requiredTier([])).toBeNull();
  });

  it("a rename out of a floor still hits through its old path", () => {
    const s = diffStat(renamed(0, 0, "src/impl/broker/tool.ts", "src/tool.ts"));
    expect(floorHits(s.paths, floors, 2)).toEqual([{ path: "src/impl/broker/tool.ts", tier: 4 }]);
  });
});

describe("diffStat on real git output", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  it("parses `git diff --numstat -z -M` with an edit, a binary file and a rename", () => {
    dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "diff-gate-"));
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
    const write = (p: string, body: string | Buffer) => {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), body);
    };
    git("init", "-q", "-b", "main");
    write("src/impl/broker/tool.ts", "export const line = 1;\n".repeat(30));
    write("a.ts", "one\ntwo\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "feature");
    write("a.ts", "one\nTWO\nthree\n");
    write("img.bin", Buffer.from([0, 1, 2, 0, 255, 0]));
    git("mv", "src/impl/broker/tool.ts", "src/tool.ts");
    git("add", "-A");
    git("commit", "-q", "-m", "change");

    const s = diffStat(git("diff", "--numstat", "-z", "-M", "main...HEAD"));
    expect(s.files).toBe(3);
    expect(s.lines).toBe(3); // a.ts: +2 -1; the binary and the pure rename add none
    expect(s.paths).toEqual(["a.ts", "img.bin", "src/impl/broker/tool.ts", "src/tool.ts"]);
  });

  it("leaves out the files the base commit marks generated, not the ones the branch marks", async () => {
    dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "diff-gate-"));
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
    const trusted = async (args: string[]) => sh(...args);
    sh("init", "-q", "-b", "main");
    writeFileSync(join(dir, ".gitattributes"), "gen.json linguist-generated\n");
    writeFileSync(join(dir, "keep.ts"), "x\n");
    sh("add", "-A");
    sh("commit", "-q", "-m", "base");
    const base = sh("rev-parse", "HEAD").trim();
    sh("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "gen.json"), "g\n".repeat(3000));
    writeFileSync(join(dir, "hand.ts"), "h\n".repeat(4000));
    // The branch marks its own hand-written file generated: the base's marks decide, so it still counts.
    writeFileSync(join(dir, ".gitattributes"), "gen.json linguist-generated\nhand.ts linguist-generated\n");
    sh("add", "-A");
    sh("commit", "-q", "-m", "change");

    const gates = await diffGates(trusted, base, { tier: 1 }, { max_diff_lines: 5000, max_diff_files: 80, floors: [{ prefix: "gen.json", tier: 3 }] });
    expect(gates.stat).toEqual({ lines: 4001, files: 2, paths: [".gitattributes", "gen.json", "hand.ts"], generated: ["gen.json"] });
    expect(gates.size).toBeNull();
    // Still in the paths the scope gate and the floor check read.
    expect(gates.paths).toContain("gen.json");
    expect(gates.floor).toEqual([{ path: "gen.json", tier: 3 }]);
    const tight = await diffGates(trusted, base, { tier: 1 }, { max_diff_lines: 4000, max_diff_files: 80, floors: [] });
    expect(tight.size).toContain("not counting 1 generated files (gen.json)");
  });

  it("a mark in the run folder's .git/info/attributes leaves nothing out", async () => {
    dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "diff-gate-"));
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
    const trusted = async (args: string[]) => sh(...args);
    sh("init", "-q", "-b", "main");
    writeFileSync(join(dir, ".gitattributes"), "gen.json linguist-generated\n");
    writeFileSync(join(dir, "keep.ts"), "x\n");
    sh("add", "-A");
    sh("commit", "-q", "-m", "base");
    const base = sh("rev-parse", "HEAD").trim();
    sh("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "gen.json"), "g\n".repeat(3000));
    writeFileSync(join(dir, "hand.ts"), "h\n".repeat(4000));
    sh("add", "-A");
    sh("commit", "-q", "-m", "change");
    const limits = { max_diff_lines: 5000, max_diff_files: 80, floors: [] };
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    // An empty file marks nothing, so the base's marks still apply.
    writeFileSync(join(dir, ".git", "info", "attributes"), "");
    expect((await diffGates(trusted, base, { tier: 1 }, limits)).stat.generated).toEqual(["gen.json"]);
    // The agent marks its own file generated there: no mark is trusted, every file counts.
    writeFileSync(join(dir, ".git", "info", "attributes"), "hand.ts linguist-generated\n");
    const gates = await diffGates(trusted, base, { tier: 1 }, limits);
    expect(gates.stat).toMatchObject({ lines: 7000, files: 2, generated: [] });
    expect(gates.size).toContain("7000 lines");
  });
});

describe("diff limit config keys", () => {
  it("defaults: max_diff_lines 1500, max_diff_files 40", () => {
    expect(diffLimits({})).toEqual({ max_diff_lines: 1500, max_diff_files: 40 });
    expect(DIFF_LIMIT_DEFAULTS).toEqual({ max_diff_lines: 1500, max_diff_files: 40 });
    expect(diffLimits({ max_diff_lines: 10 })).toEqual({ max_diff_lines: 10, max_diff_files: 40 });
  });

  it("a zero or non-integer value fails", () => {
    expect(() => diffLimits({ max_diff_lines: 0 })).toThrow(/max_diff_lines must be a positive integer/);
    expect(() => diffLimits({ max_diff_files: 0 })).toThrow(/max_diff_files must be a positive integer/);
    expect(() => diffLimits({ max_diff_lines: 1.5 })).toThrow(/max_diff_lines/);
    expect(() => diffLimits({ max_diff_files: "40" })).toThrow(/max_diff_files/);
  });

  it("factory.config.json sets both, and loadConfig carries them into FactoryConfig", async () => {
    const root = new URL("..", import.meta.url).pathname;
    const file = JSON.parse(readFileSync(`${root}factory.config.json`, "utf8")) as Record<string, unknown>;
    expect(file).toMatchObject({ max_diff_lines: 5000, max_diff_files: 80 });
    const { config } = await loadConfig(root);
    expect(settingValues("seonWKim/software-factory", config.settings)).toMatchObject({ max_diff_lines: 5000, max_diff_files: 80 });
  });
});
