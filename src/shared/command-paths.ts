// The paths a command names (`/retry`, `/paths`): how many, which are refused, and the reply that lists them.

/** The most paths one `+paths` names (design §4, issue #280). */
export const MAX_COMMAND_PATHS = 10;

/** Why a `+paths` path is refused, or null when it is a repo-relative path with no `..` and no glob. */
export function commandPathProblem(p: string): string | null {
  if (p === "") return "an empty path";
  if (/^[/\\~]/.test(p) || /^[A-Za-z]:/.test(p)) return "an absolute path";
  if (p.split(/[/\\]/).includes("..")) return "a path with `..`";
  if (/[*?[\]{}!]/.test(p)) return "a glob";
  return null;
}

/** The exact `<command> +paths ...` reply that allows `paths`, or null: none, over MAX_COMMAND_PATHS, or a path the parser would refuse or split. */
export function retryPathsReply(paths: readonly string[], command = "/retry"): string | null {
  const unique = [...new Set(paths)];
  if (unique.length === 0 || unique.length > MAX_COMMAND_PATHS) return null;
  if (unique.some((p) => commandPathProblem(p) !== null || /[\s`]/.test(p) || p.startsWith("./"))) return null;
  return `${command} +paths ${unique.join(" ")}`;
}

/** A note typed as its whole command (`/retry +paths a.ts`, copied from a reply) without the leading `command`, as a comment is read; any other text, `/retryable` too, as it is. */
export function withoutCommandWord(text: string, command: string): string {
  const t = text.trimStart();
  return t.startsWith(command) && /^(?:\s|$)/.test(t.slice(command.length)) ? t.slice(command.length).replace(/^[^\S\r\n]+/, "") : text;
}
