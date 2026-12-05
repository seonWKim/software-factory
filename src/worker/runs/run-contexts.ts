// The owner's context folders in triage and implement runs (design 05-sandbox.md): core/config.ts `runContexts`
// picks the enabled ones a step mounts (a third source of `readable_paths`); this is the sentence its system prompt
// gets for them. It sits in the worker engine, not in a run kind folder, so runner.ts imports it.

/**
 * The sentence appended to a triage or implement system prompt for the contexts it mounts: each folder by name and
 * path, read-only, and the rule to cite each file used. Empty with none, so the prompt is unchanged.
 */
export function contextsSentence(contexts: readonly import("../../shared/config-types.js").ContextEntry[]): string {
  if (contexts.length === 0) return "";
  const list = contexts.map((c) => `${c.name} (\`${c.path}\`)`).join(", ");
  return `\n\nThe owner's context folders are mounted read-only as background: ${list}. Read them when they help, never write to them, and cite each file you used by its context and path.`;
}
