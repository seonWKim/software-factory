import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Tests and scripts take runs through the worker's bus claim (design 10-event-bus): tests through
// tests/helpers/bus-claim.ts, the responsive fixture through the built BusClaim. src/ is not scanned: the store and the
// runner still define and use claimRun until phase 4 (0bae9ac2) removes it.
// Allowed for now, each file marked with its reason: a claim whose assertions read the claim decision only claimRun
// records (wi_020d9b44), and a test whose subject is claimRun's own contract (until 0bae9ac2).

const ROOT = join(import.meta.dirname, "..");
const SELF = relative(ROOT, import.meta.filename);
const HELPER = "tests/helpers/bus-claim.ts";
const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const KEPT = [
  /claimRun stays here until wi_020d9b44dfad4de8af6e00ef00d7844e \(Run scheduler records claim decisions\) lands/,
  /claimRun's own contract \([^)]*\): stays until phase 4 \(0bae9ac2\) removes claimRun/,
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules" ? [] : e.isDirectory() ? files(join(dir, e.name)) : CODE.test(e.name) ? [join(dir, e.name)] : [],
  );
}

/** What `path` (relative to the repo root) does against the rules; empty when it keeps them. */
function problems(path: string, text: string): string[] {
  const out: string[] = [];
  if (/\bclaimRun\s*\(/.test(text) && !KEPT.some((k) => k.test(text))) out.push(`${path} calls claimRun`);
  if (path.startsWith("tests/") && path !== HELPER && /\bclaimer\s*\(/.test(text)) {
    const specs = [...text.matchAll(/^\s*import[^"']*from\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
    const helper = specs.some((s) => relative(ROOT, resolve(ROOT, path, "..", s)).replace(/\.js$/, ".ts") === HELPER);
    if (!helper) out.push(`${path} calls claimer( without importing ${HELPER}`);
  }
  return out;
}

describe("no test or script claims through store.claimRun", () => {
  it("tests/ and scripts/ take runs through the bus claim, and claimer( comes from the helper", () => {
    const found = ["tests", "scripts"].flatMap((d) => files(join(ROOT, d)))
      .map((f) => relative(ROOT, f))
      .filter((f) => f !== SELF)
      .flatMap((f) => problems(f, readFileSync(join(ROOT, f), "utf8")));
    expect(found).toEqual([]);
  });

  it("the scan flags a claimRun call, an unmarked one only, and a claimer( from anywhere but the helper", () => {
    const call = "const run = await store.claimRun({ worker_id: w1, kinds: [\"triage\"], lease_ms: 1 });";
    expect(problems("tests/x.test.ts", call)).toEqual(["tests/x.test.ts calls claimRun"]);
    expect(problems("scripts/responsive/fixture.mjs", call)).toEqual(["scripts/responsive/fixture.mjs calls claimRun"]);
    const kept = "// claimRun stays here until wi_020d9b44dfad4de8af6e00ef00d7844e (Run scheduler records claim decisions) lands; only claimRun records claim decisions today.";
    expect(problems("tests/x.test.ts", `${kept}\n${call}`)).toEqual([]);
    const use = "const c = claimer(store, clock, \"w\");";
    expect(problems("tests/worker/x.test.ts", use)).toEqual([`tests/worker/x.test.ts calls claimer( without importing ${HELPER}`]);
    expect(problems("tests/worker/x.test.ts", `import { claimer } from "./bus-claim.js";\n${use}`)).toHaveLength(1);
    expect(problems("tests/worker/x.test.ts", `import { claim, claimer } from "../helpers/bus-claim.js";\n${use}`)).toEqual([]);
  });
});
