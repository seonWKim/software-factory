// Triage's dependency proposal as pure text: its question, options and answer (src/core/task-build.ts writes the line).

/**
 * Triage's dependency proposal (design 04-triage): a request that says it runs after another local item is asked as
 * this yes/no decision, never as free text; an approved yes writes the item's `Depends on: <id>` line.
 */
export const dependencyQuestion = (id: string): string => `Depends on ${id}? yes/no`;

const DEPENDENCY_QUESTION = /^\s*Depends on ((?:wi|tk)_[\w-]+)\?\s*yes\/no\s*$/i;

/** The options of a dependency proposal, whatever triage wrote. */
export const DEPENDENCY_OPTIONS: readonly string[] = ["yes", "no"];

/** The wi_ or tk_ id a dependency proposal's question names; null for any other question. */
export function proposedDependency(question: string): string | null {
  return DEPENDENCY_QUESTION.exec(question)?.[1] ?? null;
}

/** Whether an answer to a dependency proposal is yes (`yes`, `Yes, wait`); anything else is no. */
export const answersYes = (answer: string | null): boolean => /^\s*yes\b/i.test(answer ?? "");
