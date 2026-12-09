import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunId, WorkItemId } from "../src/shared/types.js";
import { Read } from "../src/worker/tools/index.js";
import { ClaudeCodeRunner } from "../src/impl/runner/claude-code-runner.js";
import { PROMPT_FILE, STDIN_PROMPT_MAX } from "../src/impl/runner/prompt-file.js";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import type { ExecResult, Sandbox } from "../src/shared/sandbox.js";
import { tempDir } from "./helpers/temp-dir.js";

// docs/plugins/agent-runner.md, claude-code, Long prompts: the CLI refuses plain-text stdin over 10 MiB, so a prompt
// over STDIN_PROMPT_MAX goes in a file in the run's TMPDIR and stdin only names it. Before, a review of a 21 MB
// diff failed every attempt with "piped stdin input exceeds 10MB".

const RESULT = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" })}\n`;

function setup() {
  const homes = tempDir("sf-prompt-file-");
  const stdins: string[] = [];
  const sandbox: Sandbox = {
    create: async () => ({ id: "s", workdir: "/w" }),
    updateBase: async () => "base",
    exec: async (_h, _argv, opts): Promise<ExecResult> => {
      stdins.push(opts?.stdin ?? "");
      return { exit_code: 0, signal: null, stdout: RESULT, stderr: "", timed_out: false };
    },
    copyIn: async () => {},
    copyOut: async () => {},
    destroy: async () => {},
  };
  const runner = new ClaudeCodeRunner({
    sandbox,
    secrets: { get: async () => ({ reveal: () => "x" }) as never, valuesForScan: async () => [] },
    claudeConfigDir: join(homes, "cfg"),
    homesDir: homes,
    models: { cheap: "haiku", standard: "sonnet", strong: "opus" },
  });
  return { runner, stdins, file: join(homes, "run_1", "tmp", PROMPT_FILE) };
}

const IMAGE = { media_type: "image/png", data: "aW1n" } as const;

/** The stream-json user message a run with images sends on stdin. */
const message = (stdin: string) =>
  (JSON.parse(stdin) as { message: { content: { type: string; text?: string; source?: { data: string } }[] } }).message.content;

const spec = (prompt: string, images?: AgentRunSpec["images"]): AgentRunSpec => ({
  run_id: "run_1" as RunId,
  work_item_id: "wi_1" as WorkItemId,
  role: "review",
  sandbox: { id: "s", workdir: "/w" },
  system_prompt: "s",
  prompt,
  tools: [Read],
  tool_grants: [],
  lease_token: 1,
  env_allowlist: {},
  deny_paths: [],
  writable_paths: [],
  model_class: "standard",
  timeout_ms: 30_000,
  signal: new AbortController().signal,
  ...(images ? { images } : {}),
});

describe("claude-code runner: a prompt over the stdin cap goes in a file", () => {
  it("a prompt over STDIN_PROMPT_MAX: written whole to the run's TMPDIR, stdin is a short message naming that file", async () => {
    const { runner, stdins, file } = setup();
    const prompt = `## Diff\n${"+".repeat(STDIN_PROMPT_MAX)}\nEND`;
    const result = await runner.run(spec(prompt));
    expect(result.status).toBe("completed");
    expect(stdins).toHaveLength(1);
    expect(stdins[0]!.length).toBeLessThan(1000);
    expect(stdins[0]).toContain(file);
    expect(readFileSync(file, "utf8")).toBe(prompt);
  });

  it("a prompt at the cap stays on stdin as it is, and no file is written", async () => {
    const { runner, stdins, file } = setup();
    const prompt = "p".repeat(STDIN_PROMPT_MAX);
    await runner.run(spec(prompt));
    expect(stdins).toEqual([prompt]);
    expect(existsSync(file)).toBe(false);
  });

  it("a run with images and a prompt over the cap: the file holds the prompt, the text block only names it, the images stay", async () => {
    const { runner, stdins, file } = setup();
    const prompt = `## Diff\n${"+".repeat(STDIN_PROMPT_MAX)}\nEND`;
    await runner.run(spec(prompt, [IMAGE]));
    expect(stdins).toHaveLength(1);
    const [text, image, ...rest] = message(stdins[0]!);
    expect(rest).toEqual([]);
    expect(text).toMatchObject({ type: "text" });
    expect(text!.text!.length).toBeLessThan(1000);
    expect(text!.text).toContain(file);
    expect(image).toMatchObject({ type: "image", source: { data: IMAGE.data } });
    expect(readFileSync(file, "utf8")).toBe(prompt);
  });

  it("a run with images and a prompt at the cap sends the prompt inline as before, and no file is written", async () => {
    const { runner, stdins, file } = setup();
    const prompt = "p".repeat(STDIN_PROMPT_MAX);
    await runner.run(spec(prompt, [IMAGE]));
    const [text, image] = message(stdins[0]!);
    expect(text).toEqual({ type: "text", text: prompt });
    expect(image).toMatchObject({ type: "image" });
    expect(existsSync(file)).toBe(false);
  });
});
