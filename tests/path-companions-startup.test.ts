import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/load-config.js";
import { execFileSync } from "node:child_process";
import { applyCompanions } from "../src/core/companions.js";
import { annotationCompanions, readAnnotations } from "../src/shared/companion-annotations.js";
import { REPO_ROOT, answer } from "./helpers/classifier.js";
import { tempDir } from "./helpers/temp-dir.js";

// Path companions (design 04-triage.md, issue #224): a change to one path also needs others. The controller
// adds them to a triage answer's allowed_paths before the answer is checked.

const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "factory.config.json"), "utf8")) as Record<string, unknown>;

describe("path_companions load check", () => {
  describe("at startup", () => {
    afterEach(() => vi.unstubAllEnvs());
    const root = (cfg: Record<string, unknown>): string => {
      const dir = tempDir("sf-companions-");
      mkdirSync(join(dir, "prompts"));
      for (const p of ["triage", "implement", "review"]) writeFileSync(join(dir, "prompts", `${p}.md`), p);
      writeFileSync(join(dir, "factory.config.json"), JSON.stringify(cfg));
      mkdirSync(join(dir, "secrets"));
      writeFileSync(join(dir, "secrets", ".env"), "MYSQL_PASSWORD=pw\nGITHUB_TOKEN=gh\n");
      vi.stubEnv("SOFTWARE_FACTORY_SECRETS_FILE", join(dir, "secrets", ".env"));
      return dir;
    };
    const SQLITE = { ...REAL, store: { type: "sqlite" } };

    it("the repo's own entries load", async () => {
      const loaded = await loadConfig(root(SQLITE));
      expect(loaded.config.path_companions).toEqual(expect.arrayContaining([
        expect.objectContaining({ when: "docs/design.md", also: ["docs/design/"] }),
        expect.objectContaining({ when: "docs/plugins.md", also: ["docs/plugins/"] }),
      ]));
      // Every checked-in entry says why, so the spec notes it.
      expect(loaded.config.path_companions!.filter((c) => !c.reason)).toEqual([]);
    });

    const repoGit = async (args: string[]) => {
      try { return { exit_code: 0, stdout: execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) }; }
      catch (e) { return { exit_code: (e as { status?: number }).status ?? 1, stdout: "" }; }
    };

    // Issue #315: the checked-in pairs for the store interface, the config keys and a design topic file.
    const allowedFor = async (file: string): Promise<string[]> => {
      const loaded = await loadConfig(root(SQLITE));
      const annotated = annotationCompanions(await readAnnotations(repoGit), [file], []);
      const out = applyCompanions(answer({ allowed_paths: [file], files_to_change: [file], annotated_companions: annotated }), loaded.config.path_companions ?? [], []);
      return (out.answer as { allowed_paths: string[] }).allowed_paths;
    };

    it("naming the store interface adds the SQL store folder (config) and the SQLite schema and the contract test (annotations)", async () => {
      const paths = await allowedFor("src/interfaces/factory-store.ts");
      expect(paths).toEqual(expect.arrayContaining([
        "src/impl/store/sql/",
        "src/impl/store/sqlite/schema.ts",
        "tests/store-contract.test.ts",
      ]));
      expect(paths.filter((p) => p.includes("mysql"))).toEqual([]);
    });

    it("naming the config keys adds their test; naming a design topic file adds the design index", async () => {
      expect(await allowedFor("src/config-keys.ts")).toContain("tests/config-keys.test.ts");
      expect(await allowedFor("docs/design/04-triage.md")).toContain("docs/design.md");
    });

    // Decided 2026-11-16: the generated files a change implies (npm run schema:snapshot, npm run settings:catalog).
    it("naming a migration or the SQLite schema adds schema/sqlite/", async () => {
      expect(await allowedFor("src/controller/migrations/0042-example.ts")).toContain("schema/sqlite/");
      expect(await allowedFor("src/impl/store/sqlite/schema.ts")).toContain("schema/sqlite/");
    });

    // Decided 2026-11-27 (wi_fa0efebd): each settings folder adds only its owner's catalog page, not the index.
    it.each(["controller", "guards", "inbound", "outbound", "runtime", "state", "worker"])(
      "naming a setting file under src/%s/settings/ adds docs/settings/<owner>.md and not docs/settings.md",
      async (owner) => {
        const paths = await allowedFor(`src/${owner}/settings/example.setting.ts`);
        expect(paths).toContain(`docs/settings/${owner}.md`);
        expect(paths).not.toContain("docs/settings.md");
      },
    );

    // Decided 2026-11-22 (wi_3f9ab60a): the pairs behind most agent_needs_human stops of 2026-11-20..22.
    it("naming a controller migration or the SQLite schema adds src/controller/table-docs.ts", async () => {
      // The annotation glob `src/controller/migrations/**` also matches the bare folder (`**` may be empty).
      expect(await allowedFor("src/controller/migrations/")).toContain("src/controller/table-docs.ts");
      // A bare parent folder names no migration file: it adds nothing.
      expect(await allowedFor("src/controller/")).not.toContain("src/controller/table-docs.ts");
      expect(await allowedFor("src/controller/migrations/20261122T1000-x.migration.ts")).toContain("src/controller/table-docs.ts");
      expect(await allowedFor("src/impl/store/sqlite/schema.ts")).toContain("src/controller/table-docs.ts");
    });

    it("the moved pairs are annotations, no longer config entries", async () => {
      const loaded = await loadConfig(root(SQLITE));
      const pairs = loaded.config.path_companions ?? [];
      expect(pairs.filter((c) => ["src/config-keys.ts", "docs/design/"].includes(c.when))).toEqual([]);
      expect(pairs.filter((c) => c.also.includes("src/controller/table-docs.ts"))).toEqual([]);
      const store = pairs.find((c) => c.when === "src/interfaces/factory-store.ts");
      expect(store?.also).toEqual(["src/impl/store/sql/"]);
    });

    it("naming the SQL store adds its folder, for the new file its line budget needs", async () => {
      expect(await allowedFor("src/impl/store/sql/sql-factory-store.ts")).toContain("src/impl/store/sql/");
    });

    const KIND_FILES = [
      "src/core/settings.ts",
      "src/worker/settings/worker-kinds.setting.ts",
      "docs/settings/worker.md",
      "tests/settings-catalog.test.ts",
      "tests/worker-kinds.test.ts",
      "tests/architecture/rule-of-two.test.ts",
    ];
    it("a new run kind (the RunKind union and a run folder) adds WORKER_KINDS, the worker_kinds setting, its catalog page, the catalog test and the two tests that pin the kind and role lists", async () => {
      const loaded = await loadConfig(root(SQLITE));
      const files = ["src/shared/types.ts", "src/worker/runs/judge/judge.run.ts"];
      const a = applyCompanions(answer({ allowed_paths: files, files_to_change: files }), loaded.config.path_companions ?? [], []).answer as { allowed_paths: string[]; applied_defaults: string[] };
      expect(a.allowed_paths).toEqual(expect.arrayContaining(KIND_FILES));
      expect(a.applied_defaults.some((d) => d.startsWith("Added by companion rule: a new run kind"))).toBe(true);
    });

    it("an edit to one existing run, or to the types alone, adds none of the run-kind files (they are gate paths)", async () => {
      for (const file of ["src/worker/runs/review/review.run.ts", "src/shared/types.ts"]) {
        const paths = await allowedFor(file);
        expect(paths.filter((p) => KIND_FILES.includes(p))).toEqual([]);
      }
    });

    it("naming neither adds no generated file", async () => {
      const paths = await allowedFor("src/shared/policy.ts");
      expect(paths).not.toContain("schema/sqlite/");
      expect(paths).not.toContain("docs/settings.md");
      expect(paths.filter((p) => p.startsWith("docs/settings/"))).toEqual([]);
    });
  });
});
