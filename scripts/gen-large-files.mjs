// Rewrites the large-files list in AGENTS.md (design 04-agents, context budget): every code file under src/ and
// tests/ over LARGE_FILE_BYTES, by path, so agents grep these for a symbol and read a range instead of the whole file.
// No sizes, so a regeneration changes the list only when a file crosses the line. Only the text between
// `<!-- generated:large-files -->` and `<!-- /generated:large-files -->` changes. No test pins the list: any change
// can push a file over the line, and a stale entry only costs a hint, since the agent harness caps every Read and
// Bash output anyway. Run it with `npm run gen:large-files`.

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const REPO = join(import.meta.dirname, "..");
const DOC = join(REPO, "AGENTS.md");
const ROOTS = ["src", "tests"];
const CODE = /\.(ts|tsx|mjs|js)$/;
/** About 10K tokens read whole: more than one such read is a large share of a session's context. */
const LARGE_FILE_BYTES = 40_000;

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
    return CODE.test(e.name) ? [p] : [];
  });
}

const files = ROOTS.flatMap((r) => walk(join(REPO, r)))
  .map((p) => ({ path: relative(REPO, p), size: statSync(p).size }))
  .filter((f) => f.size > LARGE_FILE_BYTES)
  .map((f) => f.path)
  .sort();

const listed = (r) => files.filter((f) => f.startsWith(`${r}/`)).map((f) => `\`${f}\``).join(", ") || "none";
const body = ROOTS.map((r) => `- ${r}/: ${listed(r)}.`).join("\n");

const open = "<!-- generated:large-files -->";
const close = "<!-- /generated:large-files -->";
const doc = readFileSync(DOC, "utf8");
const start = doc.indexOf(open);
const end = doc.indexOf(close);
if (start < 0 || end < start) throw new Error(`AGENTS.md needs ${open} … ${close}`);
writeFileSync(DOC, `${doc.slice(0, start + open.length)}\n${body}\n${doc.slice(end)}`);
console.log(`AGENTS.md: ${files.length} files over ${LARGE_FILE_BYTES / 1000} KB`);
