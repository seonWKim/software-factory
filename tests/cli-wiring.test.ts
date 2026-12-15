import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildCliWiring } from "../src/cli-wiring.js";
import { Plugins, buildStatsStore, localAuth, ownerRefusal, writeRoutine } from "../src/compose.js";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const COMPOSE = /from\s+["'][^"']*\/compose\.js["']/;

describe("CLI wiring", () => {
  it("returns the compose values", () => {
    const w = buildCliWiring();
    expect(w).toMatchObject({ Plugins, localAuth, ownerRefusal, writeRoutine, buildStatsStore });
    const sorted = (o: object) => Object.keys(o).sort();
    expect(sorted(w)).toEqual(["Plugins", "addSchedule", "build", "buildSessionParts", "buildStatsStore", "buildUiParts", "cleanupReport", "createPlugin", "dailyTriggerOn", "dev", "doctor", "doctorChecks", "golden", "hostCleaner", "loadConfig", "localAuth", "localProject", "ownerRefusal", "passportKeyStep", "resolveProject", "resume", "sandboxEnforcement", "selectedSources", "session", "settingsBase", "startUi", "uiPort", "writeRoutine", "writeSkillVerdict"]);
    expect(sorted(w.session)).toEqual(["SESSION_USAGE", "parseSessionArgs", "runSession", "sessionAwake", "sessionDeps", "sessionWho"]);
    expect(sorted(w.dev)).toEqual(["processChannel", "runDev", "runDevChild", "runRoles"]);
    expect(sorted(w.resume)).toEqual(["RESUME_USAGE", "parseResumeArgs", "runResume", "runStop"]);
    expect(sorted(w.golden)).toEqual(["addCase", "buildGoldenRunDeps", "compareCases", "formatCompare", "formatReport", "genTriageDrafts", "parseAddArgs", "parseCompareArgs", "parseGenArgs", "parseRunArgs", "renderSpec", "runCases"]);
  });

  it("command.ts imports nothing from compose, re-exports no value, and opens the store through the wiring", () => {
    const src = read("src/cli/command.ts");
    expect(src).not.toMatch(COMPOSE);
    expect(src).not.toMatch(/^export \{[^}]*\b(Plugins|localAuth|ownerRefusal|writeRoutine)\b/m);
    expect(src).toMatch(/readonly wiring: CliWiring/);
    expect(src).toContain("call.openStore ?? call.wiring.buildStatsStore");
  });

  it("the ops handlers import no root module at runtime", () => {
    for (const h of ["status", "doctor", "stats", "link-code", "workers", "resume", "plugins", "golden"]) {
      const src = read(`src/cli/handlers/${h}/${h}.command.ts`);
      expect(src, h).not.toMatch(/^import (?!type\b)[^;]*from\s+["']\.\.\/\.\.\/\.\.\/(compose|setup|plugins|golden|resume-cmd)\.js["']/m);
      expect(src, h).toContain("ctx.wiring");
    }
  });

  it("main.ts builds the wiring once and passes it to the call", () => {
    const src = read("src/main.ts");
    expect(src.match(/buildCliWiring\(\)/g)).toHaveLength(1);
    expect(src).toMatch(/\bwiring,/);
  });

  it("settings, guided setup, migrate and pack import no compose module, static or dynamic, and use ctx.wiring", () => {
    for (const p of ["settings/settings.command.ts", "setup/guided.ts", "migrate/migrate.command.ts", "pack/pack.command.ts"]) {
      const src = read(`src/cli/handlers/${p}`);
      expect(src, p).not.toMatch(/^import (?!type\b)[^;]*from\s+["']\.\.\/\.\.\/\.\.\/compose\.js["']/m);
      expect(src, p).not.toMatch(/import\(\s*["']\.\.\/\.\.\/\.\.\/compose\.js["']\s*\)/);
      expect(src, p).toContain("wiring");
    }
  });

  it("attach, alarm, routine and local take the root values from ctx.wiring, not command.ts", () => {
    for (const p of ["attach/attach.command.ts", "alarm/alarm.command.ts", "routine/routine.command.ts", "routine/routine.ts", "local/local.command.ts", "local/deps.ts"]) {
      const src = read(`src/cli/handlers/${p}`);
      const fromCommand = [...src.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']\.\.\/\.\.\/command\.js["']/g)].map((m) => m[1]).join(",");
      expect(fromCommand, p).not.toMatch(/\b(Plugins|localAuth|ownerRefusal|writeRoutine)\b/);
      expect(src, p).not.toMatch(COMPOSE);
    }
    expect(read("src/cli/handlers/attach/attach.command.ts")).toContain("ctx.wiring.localAuth");
    expect(read("src/cli/handlers/alarm/alarm.command.ts")).toContain("ctx.wiring.ownerRefusal");
    expect(read("src/cli/handlers/routine/routine.command.ts")).toContain("ctx.wiring.writeRoutine");
  });

  it("command.ts imports one legacy module (the plugin registry type), so the legacy-import budget does not grow", () => {
    const targets = [...read("src/cli/command.ts").matchAll(/from\s+"(\.\.\/[^"/]+\.js)"/g)].map((m) => m[1]);
    expect(targets).toEqual(["../plugin-set.js"]);
  });

  it("command.ts names no root module in an import() type query, and restates the new wiring types", () => {
    const src = read("src/cli/command.ts");
    expect(src).not.toMatch(/import\(\s*["']\.\.\/[^"'/]+\.js["']\s*\)/);
    expect(src).not.toMatch(/import\(\s*["']\.\.\/core\//);
    for (const t of ["interface BuiltApp", "interface SettingsBase", "interface SharedStorage", "type ResumablePause", "interface GoldenRunDeps", "interface GoldenReport", "interface GoldenCompareReport"]) {
      expect(src, t).toContain(t);
    }
  });
});
