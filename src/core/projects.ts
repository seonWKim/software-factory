import type { Timestamp, UserId } from "../shared/types.js";

/**
 * Task projects (phase 1 of 3): a named group the owner puts plain tasks in, stored in `controller_projects`, a task's
 * membership in `controller_task_projects`. Not a repository: `src/shared/project.ts` is the repository key. A task may
 * be in several projects. Archive hides a project and keeps its links; delete removes it and its links, never a task.
 */

/** The longest project name, in characters, once projectName has cleaned it. */
export const MAX_PROJECT_NAME = 80;
/** The longest slug, in characters. */
export const MAX_PROJECT_SLUG = 40;

export type ProjectNameResult = { ok: true; name: string; slug: string } | { ok: false; error: string };

/** `name` trimmed with runs of whitespace as one space, its slug, or why it is refused (a tab is whitespace). Pure. */
export function projectName(raw: string): ProjectNameResult {
  if (typeof raw !== "string") return { ok: false, error: "a project name must be text" };
  // A control character other than a tab, a line break among them.
  if (/\p{Cc}/u.test(raw.replace(/\t/g, ""))) return { ok: false, error: "a project name must be one line with no control characters" };
  const name = raw.trim().replace(/\s+/g, " ");
  if (name === "") return { ok: false, error: "a project name must not be empty" };
  if ([...name].length > MAX_PROJECT_NAME) return { ok: false, error: `a project name must be at most ${MAX_PROJECT_NAME} characters` };
  const slug = projectSlug(name);
  if (slug === null) return { ok: false, error: "a project name needs at least one letter or digit" };
  return { ok: true, name, slug };
}

/**
 * The slug of `name`: lowercase, accents dropped, each run of characters that are not a letter or digit (of any
 * script) one dash, no dash at either end, at most MAX_PROJECT_SLUG characters; null when no letter or digit is left. Pure.
 */
export function projectSlug(name: string): string | null {
  const words = name.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFC").toLowerCase();
  const dashed = words.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  const slug = [...dashed].slice(0, MAX_PROJECT_SLUG).join("").replace(/-+$/, "");
  return slug === "" ? null : slug;
}

/** Whether `s` is a slug as projectSlug makes one. Pure. */
export const isProjectSlug = (s: string): boolean => s !== "" && projectSlug(s) === s;
