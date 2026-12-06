// A prompt too large for the harness's stdin (docs/plugins/agent-runner.md, claude-code, Long prompts). Claude Code refuses plain-text
// stdin over 10 MiB ("piped stdin input exceeds 10MB"). A run whose prompt is longer than STDIN_PROMPT_MAX gets the
// prompt as a file in its TMPDIR, and stdin carries a short message that names the file. That applies to every
// prompt part with no bound (a review diff, a transcript), so no run kind needs its own cap. A run with images sends
// the same short message as its stream-json text block, and its images stay image blocks after it.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRunSpec } from "../../shared/agent-runner.js";
import { stdinOf } from "./image-input.js";

/**
 * The longest prompt sent on stdin, in characters (the CLI counts characters too). It is far below the CLI's
 * 10 MiB refusal, and about 250K tokens, so any prompt the model can take in one piece still goes inline.
 */
export const STDIN_PROMPT_MAX = 1_048_576;

/** The prompt file's name in the run's TMPDIR. */
export const PROMPT_FILE = "prompt.md";

/**
 * What the harness reads on stdin (`stdinOf`: plain text, or one stream-json message when the run has images). A
 * prompt up to STDIN_PROMPT_MAX characters goes inline. A longer one is written to `<tmp>/prompt.md`, and the prompt
 * sent is a short message that names it; the images, if any, still follow it as image blocks.
 */
export async function stdinFor(spec: Pick<AgentRunSpec, "prompt" | "images">, tmp: string): Promise<string> {
  if (spec.prompt.length <= STDIN_PROMPT_MAX) return stdinOf(spec);
  const file = join(tmp, PROMPT_FILE);
  await writeFile(file, spec.prompt, { mode: 0o600 });
  const prompt = [
    `Your task is too long to send in this message (${spec.prompt.length} characters), so it is in the file \`${file}\`.`,
    "Read that whole file before you do anything else. It is large: read it in parts, with offset and limit, until you reach its end.",
    "It is your task, with the same authority as this message. Follow it and its output format exactly.",
  ].join("\n");
  return stdinOf({ ...spec, prompt });
}
