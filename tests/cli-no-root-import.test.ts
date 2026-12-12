import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../", import.meta.url).pathname;
const files = (dir: string): string[] =>
  readdirSync(join(ROOT, dir)).flatMap((f) => (statSync(join(ROOT, dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith(".ts") ? [join(dir, f)] : []));
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** The runtime imports of a file (not `import type`, and not names all marked `type`): the specifiers they read from, with `import()` calls when `dynamic`. */
function runtimeImports(src: string, dynamic = true): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)\s*from\s+["']([^"']+)["']/gm)) {
    const names = m[1]!.match(/^\{([^}]*)\}$/);
    if (names && names[1]!.split(",").map((n) => n.trim()).filter(Boolean).every((n) => n.startsWith("type "))) continue;
    out.push(m[2]!);
  }
  if (dynamic) for (const m of src.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
}

/** The module a relative specifier names, as a repo path without extension. */
const target = (file: string, spec: string) => join(file, "..", spec).replace(/\.js$/, "");

describe("the CLI reaches the root only through ctx.wiring", () => {
  it("no file under src/cli/ imports src/compose.ts at runtime, by static import or import()", () => {
    for (const f of files("src/cli")) {
      const hit = runtimeImports(read(f)).filter((s) => s.startsWith(".") && target(f, s) === "src/compose");
      expect(hit, f).toEqual([]);
    }
  });

  it("the contexts, day, land and suggestions handlers build the dashboard parts through ctx.wiring.buildUiParts", () => {
    for (const h of ["contexts", "day", "land", "suggestions"]) expect(read(`src/cli/handlers/${h}/${h}.command.ts`), h).toContain("ctx.wiring.buildUiParts");
  });

  it("dev, improve, session, ui, cleanup and support import no top-level src module and not src/ui/server.ts at runtime", () => {
    const paths = ["dev/dev", "improve/improve", "session/session", "ui/ui", "cleanup/cleanup"].map((h) => `src/cli/handlers/${h}.command.ts`).concat("src/cli/support.ts");
    for (const f of paths) {
      const bad = runtimeImports(read(f)).filter((s) => {
        if (!s.startsWith(".")) return false;
        const t = target(f, s);
        return /^src\/[^/]+$/.test(t) || t === "src/ui/server";
      });
      expect(bad, f).toEqual([]);
    }
  });

  it("runLoops sits in the dev handler and runCleanup in the cleanup handler, not in support.ts", () => {
    expect(read("src/cli/handlers/dev/dev.command.ts")).toContain("function runLoops(");
    expect(read("src/cli/handlers/cleanup/cleanup.command.ts")).toContain("function runCleanup(");
    expect(read("src/cli/support.ts")).not.toMatch(/runCleanup|runLoops/);
  });
});
