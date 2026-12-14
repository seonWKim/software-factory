// Companion annotations (design 04-companions.md, 2026-12-07): a comment line in the companion file itself says which
// changes need that file. Triage reads them from the base checkout and adds the file to `allowed_paths`.
//
// The form, one line starting a comment (`//`, `/*`, `*`, `#` or `<!--`):
//   @companion-of <glob or kind>: <what to add here>
// A token with `/` or `*` is a glob over tracked paths (`*` stays in one folder, `**` crosses folders, `?` is one
// character). Any other token is a kind: lowercase words with hyphens, named by triage's `change_kinds`.

/** A git call on a checkout: its exit code and output (the same shape as `PinGit` in src/worker/triage-pins.ts). */
export type AnnotationGit = (args: string[]) => Promise<{ exit_code: number | null; stdout: string }>;

/** One annotation: the file that carries it, its token (glob or kind) and what to add there. */
export interface Annotation {
  file: string;
  token: string;
  note: string;
}

/** A companion an annotation put on an answer: the path to allow, the changed file or kind that asked, and the note. */
export interface AnnotatedCompanion {
  path: string;
  because: string;
  reason: string;
}

/** Where annotations are read from. The review golden fixtures hold copied diffs with the same text, so they are skipped. */
export const ANNOTATION_ROOTS = ["src", "prompts", "docs", "tests", "SET_UP.md", "ARCHITECTURE.md"] as const;
const SKIPPED = ":(exclude)src/worker/roles/review/golden";

const LINE = /^\s*(?:\/\/|\/\*+|\*|#|<!--)\s*@companion-of\s+(\S+):\s+(.*?)\s*(?:\*\/|-->)?\s*$/;
const KIND = /^[a-z]+(?:-[a-z]+)*$/;

/** True for a token that is a glob (it holds `/` or `*`). */
export const isGlobToken = (token: string): boolean => /[/*]/.test(token);

/** True for a well-formed token: a glob without spaces or angle brackets, or a kind. */
export const validToken = (token: string): boolean => (isGlobToken(token) ? !/[<>\s]/.test(token) : KIND.test(token));

/** The annotation on one line of `file`, or null. */
export function parseAnnotationLine(file: string, line: string): Annotation | null {
  const m = LINE.exec(line);
  if (!m || !validToken(m[1]!) || m[2]!.trim() === "") return null;
  return { file, token: m[1]!, note: m[2]!.trim() };
}

/** A glob as a regular expression: `**` any characters, `*` any but `/`, `?` one but `/`. */
function globRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** True when `path` matches `glob`. */
export const globMatches = (glob: string, path: string): boolean => globRegExp(glob).test(path);

/** Every annotation in the tracked files of the checkout `git` runs in (one `git grep`; none when git cannot run). */
export async function readAnnotations(git: AnnotationGit): Promise<Annotation[]> {
  const r = await git(["grep", "--cached", "-I", "-n", "-e", "@companion-of", "--", ...ANNOTATION_ROOTS, SKIPPED]);
  if (r.exit_code !== 0) return [];
  const out: Annotation[] = [];
  for (const row of r.stdout.split("\n")) {
    const m = /^([^:]+):\d+:(.*)$/.exec(row);
    const a = m ? parseAnnotationLine(m[1]!, m[2]!) : null;
    if (a) out.push(a);
  }
  return out;
}

/** The kinds the annotations declare, sorted. */
export const annotationKinds = (annotations: readonly Annotation[]): string[] =>
  [...new Set(annotations.filter((a) => !isGlobToken(a.token)).map((a) => a.token))].sort();

/**
 * The companions the annotations add for an answer: each glob annotation for the `files` it matches, each kind
 * annotation for a kind in `kinds`. A file never brings itself.
 */
export function annotationCompanions(annotations: readonly Annotation[], files: readonly string[], kinds: readonly string[]): AnnotatedCompanion[] {
  const out: AnnotatedCompanion[] = [];
  for (const a of annotations) {
    const because = isGlobToken(a.token) ? files.find((f) => f !== a.file && globMatches(a.token, f)) : kinds.includes(a.token) ? a.token : undefined;
    if (because !== undefined) out.push({ path: a.file, because, reason: `${a.file}: ${a.note}` });
  }
  return out;
}
