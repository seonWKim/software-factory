// The import's check of a whole skill folder (design 11-plugin-import). It only reads: nothing is run or written, and no
// symbolic link is followed. Each finding is `<rule> in <relative file>`:
// - `link`: a symbolic link;
// - `script`: a script extension, a `#!` start or any executable bit;
// - `download-and-run`: text that pipes curl or wget into a shell or interpreter, or says to download and then run;
// - each rule the egress scanner reports for a text file (channel `tool_result`);
// - `unreadable`: a file or folder that could not be read, so one that was not checked never passes.

import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { EgressScanner } from "../shared/egress-scanner.js";

const SCRIPT_EXTENSION = /\.(?:sh|bash|zsh|py|rb|pl|js|mjs|cjs|ts|ps1)$/i;
/** A file with a NUL byte in this many first bytes is not text. */
const TEXT_WINDOW = 8000;

const INTERPRETER = "(?:(?:ba|z|da|k|c|tc|fi)?sh|python[\\d.]*|perl|ruby|node|deno|bun|php|pwsh)";
const IS_INTERPRETER = new RegExp(`^${INTERPRETER}$`);
const RUNS_TEXT = new RegExp(`\\b(?:${INTERPRETER}|eval|source)\\b`);
/** A command after a download that runs a file, which group 1 names. */
const RUNS_FILE = new RegExp(`(?:&&|;|\\n)\\s*(?:sudo\\s+)?(?:(?:${INTERPRETER}|source|chmod\\s+\\S+)\\s+(?:-\\S+\\s+)*|\\./)([\\w./~-]+)`, "g");
const RUN_IT = /\b(?:(?:run|execute|install|source|eval)\s+(?:it|them)|(?:run|execute)\s+(?:the|that|this)\s+(?:\w+\s+)?(?:script|file|binary|installer|program|archive))\b/i;
/** How far after a download the words or the command that run it may be; it also bounds the work on a hostile file. */
const RUN_WINDOW = 300;

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The program a piped command starts, past `sudo`, `env`, options and assignments; markdown after its name is cut. */
function programOf(command: string): string {
  const word = command.trim().split(/\s+/).find((w) => !/^-|=/.test(w) && !/^(?:sudo|env)$/.test(baseName(w))) ?? "";
  return /^[\w.-]*/.exec(baseName(word))![0];
}

/** True for a line whose curl or wget output goes to a shell or interpreter, by a pipe or a substitution. */
function pipesToInterpreter(line: string): boolean {
  const at = line.search(/\b(?:curl|wget)\b/);
  if (at < 0) return false;
  if (line.slice(at).split(/(?<!\|)\|(?!\|)/).slice(1).some((c) => IS_INTERPRETER.test(programOf(c)))) return true;
  const substituted = [...line.matchAll(/(?:<\(|\$\()\s*(?:curl|wget)\b/g)].at(-1);
  return substituted !== undefined && RUNS_TEXT.test(line.slice(0, substituted.index));
}

/** True for text that downloads and then runs what it downloaded, in words or as commands. */
function downloadsThenRuns(text: string): boolean {
  for (const m of text.matchAll(/\b(?:download(?:ing)?|fetch|curl|wget)\b/gi)) {
    const after = text.slice(m.index, m.index + RUN_WINDOW);
    if (RUN_IT.test(after)) return true;
    for (const run of after.matchAll(RUNS_FILE)) {
      const named = after.slice(0, run.index).split(/[\s"'`|&;]+/).map(baseName);
      if (named.includes(baseName(run[1]!))) return true;
    }
  }
  return false;
}

function downloadAndRun(raw: string): boolean {
  const text = raw.replace(/\\\r?\n/g, " ");
  return text.split("\n").some(pipesToInterpreter) || downloadsThenRuns(text);
}

/** The rules one file breaks. */
async function fileRules(path: string, scanner: EgressScanner): Promise<string[]> {
  const { mode } = await lstat(path);
  const bytes = await readFile(path);
  const rules: string[] = [];
  if (SCRIPT_EXTENSION.test(path) || bytes.subarray(0, 2).toString("latin1") === "#!" || (mode & 0o111) !== 0) rules.push("script");
  if (bytes.subarray(0, TEXT_WINDOW).includes(0)) return rules;
  const text = bytes.toString("utf8");
  if (downloadAndRun(text)) rules.push("download-and-run");
  const scan = await scanner.scan("tool_result", text);
  return scan.clean ? rules : [...rules, ...new Set(scan.findings.map((f) => f.rule))];
}

/** The findings of the skill folder `folder`, in path order; empty when it is clean. */
export async function scanSkillFolder(folder: string, scanner: EgressScanner): Promise<string[]> {
  const walk = async (rel: string): Promise<string[]> => {
    const entries = await readdir(join(folder, rel), { withFileTypes: true }).catch(() => null);
    if (entries === null) return [`unreadable in ${rel || "."}`];
    const out: string[] = [];
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isSymbolicLink()) out.push(`link in ${name}`);
      else if (e.isDirectory()) out.push(...(await walk(name)));
      else if (e.isFile()) out.push(...(await fileRules(join(folder, name), scanner).catch(() => ["unreadable"])).map((rule) => `${rule} in ${name}`));
    }
    return out;
  };
  return walk("");
}
