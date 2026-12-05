// The forge budget's status as intake reads it, and how long a rate limit asks it to wait.

/**
 * The forge's core rate limit as one process sees it (design §5 Sources, call budget): the forge's limit,
 * remaining calls and reset time, this process's `budget_share`, the calls it may count (`share_limit`, null before
 * the forge reported a limit) and its counted calls in the window. `waiting`: no calls left before the reset; `low`:
 * optional reads wait (under `min_remaining`, or the share is used).
 */
export interface GitHubBudgetStatus {
  limit: number;
  remaining: number;
  reset_at: string;
  budget_share: number;
  share_limit: number | null;
  counted: number;
  state: "ok" | "low" | "waiting";
  as_of: string;
}

/** The reset time a call refused for a used-up rate limit waits for (its `wait_until`), else null. */
export function rateLimitWait(err: unknown): string | null {
  const v = err instanceof Error ? (err as { wait_until?: unknown }).wait_until : undefined;
  return typeof v === "string" && v !== "" ? v : null;
}
