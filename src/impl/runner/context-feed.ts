// The context of each model call, read from the Claude CLI's stream (design 05-run-failures, context ceiling), and the
// output caps that keep one tool call from filling it (design 04-agents, context budget). Split out of
// claude-code-runner.ts, which is at its file budget.

/** An unfinished stdout line longer than this is dropped: an assistant event's usage sits near its start, a line that long is a tool result. */
const PARTIAL_LIMIT = 4 * 1024 * 1024;

interface AssistantEvent { type?: unknown; message?: { id?: unknown; usage?: Record<string, unknown> } }

/** One stream event, or null when the line is not a JSON object. */
function parseEvent(line: string): AssistantEvent | null {
  try {
    const v: unknown = JSON.parse(line.trim());
    return v !== null && typeof v === "object" ? (v as AssistantEvent) : null;
  } catch {
    return null;
  }
}

const count =(n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0);

/**
 * A stdout feed that calls `on` once per model call (an `assistant` message id; the CLI prints one event per content
 * block, each with its message's usage) with that call's context: input + cache read + cache write tokens. No `on`: undefined, nothing is read.
 */
export function contextFeed(on: ((tokens: number) => void) | undefined): ((chunk: string) => void) | undefined {
  if (!on) return undefined;
  let partial = "";
  let last: string | null = null;
  return (chunk) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    if (partial.length > PARTIAL_LIMIT) partial = "";
    for (const line of lines) {
      // Cheap skip: only assistant events carry a model call's usage.
      if (!line.includes('"assistant"')) continue;
      const event = parseEvent(line);
      const message = event?.type === "assistant" ? event.message : undefined;
      if (typeof message?.id !== "string" || !message.usage || message.id === last) continue;
      last = message.id;
      const u = message.usage;
      on(count(u.input_tokens) + count(u.cache_read_input_tokens) + count(u.cache_creation_input_tokens));
    }
  };
}

/**
 * Output caps of one tool call (design 04-agents, context budget): whole-file reads and unbounded `cat` output
 * filled implement sessions up to the context ceiling. Claude Code cuts a Read past
 * `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS` to the lines that fit and says how many the file has; it saves a Bash
 * output past `bashOutputMaxChars` to a file and gives the agent a 2 KB preview and the path. Code constants.
 */
const READ_MAX_OUTPUT_TOKENS = 6_000;
const BASH_OUTPUT_MAX_CHARS = 12_000;

/** The harness settings' `env` (`base` plus the Read cap) and the Bash cap, to spread into the settings object. */
export function withOutputCaps(base: Record<string, string>): { env: Record<string, string>; bashOutputMaxChars: number } {
  const env = { ...base, CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: String(READ_MAX_OUTPUT_TOKENS) };
  return { env, bashOutputMaxChars: BASH_OUTPUT_MAX_CHARS };
}
