// The claude-cli provider's text callback (design 04-chat-agent, docs/plugins/llm-provider.md): with `onText`, the CLI
// runs with stream-json output and partial messages, and each text piece of the answer reaches the callback while the
// CLI still runs; with tools offered, the pieces come from the structured reply's answer field. The final text is
// unchanged, and without a callback the call is as before. A fake claude CLI (a shell script); no live model call.

import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeCliLLMProvider, answerSoFar, textPieces } from "../src/impl/llm/claude-cli-llm-provider.js";
import type { LLMRequest } from "../src/interfaces/llm-provider.js";
import type { SecretStore } from "../src/interfaces/secret-store.js";

/** One credential: the provider puts it in the CLI's environment; the fake CLI ignores it. */
const secrets = {
  get: async (name: string) => ({ name, reveal: () => "unused", toString: () => "[secret]", toJSON: () => "[secret]" }),
  valuesForScan: async () => ["unused"],
} as unknown as SecretStore;

const REQ: LLMRequest = { model_class: "cheap", messages: [{ role: "user", content: "Hi" }], max_tokens: 100, data_env: "test" };
const TOOLS = [{ name: "list_features", description: "Lists features.", parameters: { type: "object" } }];

const delta = (d: Record<string, unknown>) => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: d } });
const text = (t: string) => delta({ type: "text_delta", text: t });
const json = (t: string) => delta({ type: "input_json_delta", partial_json: t });
const start = JSON.stringify({ type: "stream_event", event: { type: "message_start", message: {} } });

/**
 * A fake claude CLI that prints `first`, waits until the callback has written `marker` (at most about 5 s), then
 * marks that it waited and prints `rest`; it keeps its argv. So a piece the callback gets before the CLI ends proves it came as it arrived.
 */
function fakeClaude(first: string[], rest: string[]): { bin: string; dir: string; marker: string; argv: () => string[][] } {
  const dir = mkdtempSync(join(tmpdir(), "sf-cli-stream-"));
  const bin = join(dir, "claude");
  const marker = join(dir, "seen");
  const echo = (lines: string[]) => lines.map((l) => `printf '%s\\n' '${l.replace(/'/g, "'\\''")}'`);
  writeFileSync(bin, [
    "#!/bin/sh",
    `n=$(ls "${dir}" | grep -c '^argv-')`,
    `for a in "$@"; do printf '%s\\0' "$a"; done > "${dir}/argv-$n"`,
    "cat > /dev/null",
    ...echo(first),
    `i=0; while [ ! -f "${marker}" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done`,
    `touch "${dir}/waited"`,
    ...echo(rest),
    "",
  ].join("\n"));
  chmodSync(bin, 0o755);
  const argv = () => readdirSync(dir).filter((f) => f.startsWith("argv-")).sort().map((f) => readFileSync(join(dir, f), "utf8").split("\0").slice(0, -1));
  return { bin, dir, marker, argv };
}

const provider = (f: { bin: string; dir: string }) => new ClaudeCliLLMProvider({
  secrets, claudeConfigDir: join(f.dir, "config"), workDir: join(f.dir, "work"), models: { cheap: "c", standard: "s", strong: "x" }, claudeBin: f.bin,
});

const result = (r: Record<string, unknown>) => JSON.stringify({ type: "result", is_error: false, usage: { input_tokens: 3, output_tokens: 2 }, total_cost_usd: 0.001, ...r });

describe("claude-cli provider with a text callback", () => {
  it("passes each text piece to the callback as the CLI prints it, and answers the same final text", async () => {
    const f = fakeClaude([start, text("Hello, "), text("owner")], [text("."), result({ result: "Hello, owner." })]);
    const pieces: { piece: string; cliDone: boolean }[] = [];
    const r = await provider(f).complete({
      ...REQ,
      onText: (piece) => {
        pieces.push({ piece, cliDone: existsSync(join(f.dir, "waited")) });
        writeFileSync(f.marker, "");
      },
    });
    expect(r).toMatchObject({ text: "Hello, owner.", stop_reason: "end", usage: { input_tokens: 3, output_tokens: 2, cost_usd: 0.001 } });
    expect(pieces.map((p) => p.piece).join("")).toBe("Hello, owner.");
    expect(pieces.map((p) => p.piece)).toEqual(["Hello, ", "owner", "."]);
    // The first two pieces came while the CLI was still waiting for them: before it printed the rest.
    expect(pieces.map((p) => p.cliDone)).toEqual([false, false, true]);
    const argv = f.argv()[0]!;
    expect(argv[argv.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(argv).toContain("--verbose");
    expect(argv).toContain("--include-partial-messages");
    expect(argv).not.toContain("--input-format");
  });

  it("with tools offered, streams the structured reply's answer field, never its tool calls", async () => {
    const f = fakeClaude(
      [start, text("thinking out loud"), json('{"tool_calls":[{"name":"list_features","arguments":{"area":"a\\"b"}}],"ans'), json('wer":"Two '), json("are\\u0020th")],
      [json('ere\\n\\"ok\\""}'), result({ result: "", structured_output: { answer: 'Two are there\n"ok"', tool_calls: [] } })],
    );
    const pieces: string[] = [];
    const r = await provider(f).complete({ ...REQ, tools: TOOLS, onText: (p) => { pieces.push(p); writeFileSync(f.marker, ""); } });
    expect(r).toMatchObject({ text: 'Two are there\n"ok"', stop_reason: "end" });
    expect(pieces.join("")).toBe('Two are there\n"ok"');
    expect(pieces[0]).toBe("Two ");
    expect(pieces.join("")).not.toContain("thinking");
  });

  it("without a callback runs the CLI with json output, as before", async () => {
    const f = fakeClaude([], [result({ result: "Plain." })]);
    writeFileSync(f.marker, "");
    const r = await provider(f).complete(REQ);
    expect(r).toMatchObject({ text: "Plain.", stop_reason: "end" });
    const argv = f.argv()[0]!;
    expect(argv[argv.indexOf("--output-format") + 1]).toBe("json");
    expect(argv).not.toContain("--include-partial-messages");
    expect(argv).not.toContain("--verbose");
  });
});

describe("textPieces and answerSoFar", () => {
  it("joins lines cut across chunks and starts a new message's answer again", () => {
    const pieces: string[] = [];
    const read = textPieces(true, (p) => pieces.push(p));
    const line = `${json('{"answer":"ab')}\n`;
    read(line.slice(0, 10));
    read(line.slice(10));
    read(`${start}\n${json('{"answer":"cd"}')}\n`);
    expect(pieces).toEqual(["ab", "cd"]);
  });

  it("reads the top-level answer string as far as it goes", () => {
    expect(answerSoFar("")).toBe("");
    expect(answerSoFar('{"answer"')).toBe("");
    expect(answerSoFar('{"answer": "a\\')).toBe("a");
    expect(answerSoFar('{"answer": "a\\u00')).toBe("a");
    expect(answerSoFar('{"x":{"answer":"no"},"answer":"yes')).toBe("yes");
    expect(answerSoFar('{"x":"answer","answer":"y"}')).toBe("y");
  });
});
