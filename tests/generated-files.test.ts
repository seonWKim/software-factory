import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RunFailure } from "../src/worker/support.js";
import { Worker } from "../src/worker/runner.js";
import { bothChangedSources, isGeneratedPath, onlyGenerated, rebuildGenerated, takeGenerated, withoutGenerated } from "../src/worker/generated.js";
import { checkConfigKeys } from "../src/config-keys.js";
import { coordinationConfig } from "../src/core/config.js";
import { DEFAULT_COORDINATION, coordinationCost, pathWeight } from "../src/core/coordination.js";

const GEN = ["docs/api/openapi.json", "web/src/api/generated.ts"];
const S = { ...DEFAULT_COORDINATION, generated: GEN };

describe("generated files weigh nothing", () => {
  it("a generated path weighs 0, keeps its conflict count, and a folder entry covers files under it", () => {
    const conflicts = new Map([["docs/api/openapi.json", 5], ["gen/a.ts", 4]]);
    expect(pathWeight("docs/api/openapi.json", conflicts, S)).toMatchObject({ weight: 0, conflicts: 5 });
    expect(pathWeight("gen/a.ts", conflicts, { ...S, generated: ["gen/"] }).weight).toBe(0);
    expect(pathWeight("docs/api/openapi.json", conflicts, DEFAULT_COORDINATION).weight).toBeGreaterThan(0);
  });

  it("two items sharing only generated files have no shared paths and cost 0", () => {
    const conflicts = new Map([["web/src/api/generated.ts", 9]]);
    const r = coordinationCost([...GEN, "src/a.ts"], [...GEN, "src/b.ts"], conflicts, S);
    expect(r).toEqual({ shared: [], cost: 0 });
    expect(coordinationCost(GEN, GEN, conflicts, DEFAULT_COORDINATION).cost).toBeGreaterThanOrEqual(2.5);
  });

  it("a malformed entry fails with a message naming generated; absent is off", () => {
    for (const generated of ["x", [""], [1], {}]) {
      expect(() => coordinationConfig({ generated })).toThrow(/generated/);
      expect(() => checkConfigKeys({ generated })).toThrow(/generated/);
    }
    expect(coordinationConfig({}).generated).toBeUndefined();
    expect(coordinationConfig({ generated: GEN }).generated).toEqual(GEN);
  });

  it("factory.config.json lists the two API files", () => {
    const cfg = JSON.parse(readFileSync(new URL("../factory.config.json", import.meta.url), "utf8"));
    expect(cfg.generated).toEqual(expect.arrayContaining(GEN));
  });
});

const CMD = ["npm", "run", "gen:api"];

/** A worker with only what generated.ts reads: the config, a sandbox that records its commands, git and MergeIO fakes. */
function fake(opts: { command?: string[]; fail?: string[]; stages?: Record<string, string | null>; git?: Record<string, string> } = {}) {
  const ran: string[] = [];
  const gitCalls: string[] = [];
  const written: Record<string, string> = {};
  const exec = async (_h: unknown, argv: string[]) => {
    ran.push(argv.join(" "));
    return { exit_code: opts.fail?.includes(argv.join(" ")) ? 3 : 0, stdout: "", stderr: "" };
  };
  const w = {
    cfg: {
      coordination: { ...S, ...(opts.command ? { generated_command: opts.command } : {}) },
      repo: { install_command: ["npm", "ci"] }, run_timeout_ms: 1000,
    },
    d: { sandbox: { exec }, toolEnv: {} },
    mergeIO: () => ({
      stage: async (path: string) => opts.stages?.[path] ?? null,
      write: async (path: string, text: string) => { written[path] = text; },
    }),
    gitRaw: async (_h: unknown, args: string[]) => {
      gitCalls.push(args.join(" "));
      return { exit_code: 0, stdout: opts.git?.[args.join(" ")] ?? "", stderr: "" };
    },
    git: async (_h: unknown, args: string[]) => opts.git?.[args.join(" ")] ?? "",
  };
  return { w: w as never, ran, gitCalls, written };
}

describe("generated conflicts are rebuilt, not merged by hand", () => {
  it("the path test covers an entry and a folder entry; withoutGenerated drops them", () => {
    const f = fake({ command: CMD });
    expect(isGeneratedPath(f.w, "docs/api/openapi.json")).toBe(true);
    expect(isGeneratedPath(f.w, "src/a.ts")).toBe(false);
    expect(withoutGenerated(f.w, [...GEN, "src/a.ts"])).toEqual(["src/a.ts"]);
    const folder = { cfg: { coordination: { ...S, generated: ["gen/"] } } } as never;
    expect(isGeneratedPath(folder, "gen/x/y.ts")).toBe(true);
  });

  it("takes the branch side of generated files only; another file stays for the agent", async () => {
    const f = fake({ command: CMD, stages: { "docs/api/openapi.json": "branch", "web/src/api/generated.ts": "branch ts" } });
    const r = await takeGenerated(f.w, {} as never, [...GEN, "src/a.ts"]);
    expect(r).toEqual({ taken: GEN, rest: ["src/a.ts"] });
    expect(f.written).toEqual({ "docs/api/openapi.json": "branch", "web/src/api/generated.ts": "branch ts" });
    expect(onlyGenerated(f.w, GEN)).toBe(true);
    expect(onlyGenerated(f.w, [...GEN, "src/a.ts"])).toBe(false);
  });

  it("with no generated_command nothing is taken: the agent gets every conflict as today", async () => {
    const f = fake({ stages: { "docs/api/openapi.json": "branch" } });
    expect(await takeGenerated(f.w, {} as never, GEN)).toEqual({ taken: [], rest: GEN });
    expect(f.written).toEqual({});
    expect(onlyGenerated(f.w, GEN)).toBe(false);
    await rebuildGenerated(f.w, {} as never, []);
    expect(f.ran).toEqual([]);
  });

  it("the install step runs, then the command, then the generated paths are staged", async () => {
    const f = fake({ command: CMD });
    await rebuildGenerated(f.w, {} as never, GEN);
    expect(f.ran).toEqual(["npm ci", "npm run gen:api"]);
    expect(f.gitCalls).toEqual(GEN.map((p) => `add -A -- ${p}`));
  });

  it("a failing command aborts the merge, stages nothing and names the command and its exit code", async () => {
    const f = fake({ command: CMD, fail: ["npm run gen:api"] });
    const err = await rebuildGenerated(f.w, {} as never, GEN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunFailure);
    expect((err as RunFailure).message).toMatch(/npm run gen:api.*exited 3/);
    expect(f.gitCalls.some((c) => c.endsWith("merge --abort"))).toBe(true);
    expect(f.gitCalls.some((c) => c.startsWith("add"))).toBe(false);
  });

  it("a failing install aborts the merge before the command runs", async () => {
    const f = fake({ command: CMD, fail: ["npm ci"] });
    await expect(rebuildGenerated(f.w, {} as never, GEN)).rejects.toThrow(/npm ci/);
    expect(f.ran).toEqual(["npm ci"]);
    expect(f.gitCalls.some((c) => c.endsWith("merge --abort"))).toBe(true);
  });

  it("the merge check rebuilds when the base and the branch each changed a file outside the generated list", async () => {
    const git = (head: string[], ref: string[]) => ({
      "merge-base HEAD origin/b": "fork\n",
      "diff --name-only -z --no-renames fork HEAD": head.join("\0"),
      "diff --name-only -z --no-renames fork origin/b": ref.join("\0"),
    });
    const both = fake({ command: CMD, git: git(["src/a.ts"], ["src/b.ts"]) });
    expect(await bothChangedSources(both.w, {} as never, "origin/b")).toBe(true);
    const oneSide = fake({ command: CMD, git: git(["docs/api/openapi.json"], ["src/b.ts"]) });
    expect(await bothChangedSources(oneSide.w, {} as never, "origin/b")).toBe(false);
    const off = fake({ git: git(["src/a.ts"], ["src/b.ts"]) });
    expect(await bothChangedSources(off.w, {} as never, "origin/b")).toBe(false);
  });

  it("a generated conflict is not recorded as a learned conflict; none left: no store call", async () => {
    const calls: { paths: readonly string[] }[] = [];
    const self = { cfg: { coordination: S }, d: { store: { recordConflicts: async (c: { paths: readonly string[] }) => { calls.push(c); } }, log: { warn: () => {} } } };
    const item = { id: "wi_1", project: "p" } as never;
    await Worker.prototype.recordConflicts.call(self as never, item, "sha", [...GEN, "src/a.ts"]);
    await Worker.prototype.recordConflicts.call(self as never, item, "sha", GEN);
    expect(calls.map((c) => c.paths)).toEqual([["src/a.ts"]]);
  });

  it("generated_command must be a non-empty argv of non-empty strings; absent is off; this repo sets it", () => {
    for (const generated_command of ["npm run gen:api", [], [""], [1], {}]) {
      expect(() => coordinationConfig({ generated_command })).toThrow(/generated_command/);
    }
    expect(coordinationConfig({}).generated_command).toBeUndefined();
    expect(coordinationConfig({ generated_command: CMD }).generated_command).toEqual(CMD);
    expect(() => checkConfigKeys({ generated_command: CMD })).not.toThrow();
    const cfg = JSON.parse(readFileSync(new URL("../factory.config.json", import.meta.url), "utf8"));
    expect(cfg.generated_command).toEqual(CMD);
  });
});
