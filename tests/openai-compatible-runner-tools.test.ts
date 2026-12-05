import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Grep, Read } from "../src/worker/tools/index.js";
import { BASH_REFUSAL } from "../src/impl/runner/openai-compatible-runner.js";
import {
  DENIED_SECRET, ENV_SECRET, KEY, OUTSIDE_SECRET, RecordingSandbox, final, outside, runner, serve, spec, toolCall, toolMessages, useFakeServers, useWorkdir, workdir,
} from "./helpers/openai-compatible-runner-fixtures.js";

useFakeServers();
useWorkdir();

describe("file guards (the shared tools)", () => {
  it("reads a workdir file and returns it to the model", async () => {
    const s = await serve(toolCall("Read", { file_path: "docs/notes.txt" }), final({ answer: "42" }));
    const res = await runner(s).run(spec());
    expect(res).toMatchObject({ status: "completed", output: { answer: "42" } });
    expect(toolMessages(s, 1)[0]).toContain("the answer is 42");
  });

  it("refuses a Read of a .env file or of a path outside the workdir as a tool result, and the run goes on", async () => {
    const s = await serve(
      toolCall("Read", { file_path: ".env" }),
      toolCall("Read", { file_path: join(outside, "secret.txt") }),
      toolCall("Read", { file_path: "vault/key.txt" }),
      final({ answer: "done" }),
    );
    const res = await runner(s).run(spec());
    expect(res).toMatchObject({ status: "completed", output: { answer: "done" } });
    const results = toolMessages(s, 3);
    expect(results).toHaveLength(3);
    expect(results[0]).toMatch(/^error: refused: .*denied path/);
    expect(results[1]).toMatch(/^error: refused: .*outside the workdir/);
    expect(results[2]).toMatch(/^error: refused: .*denied path/);
    for (const text of [res.transcript, ...s.requests.map((r) => r.body)]) {
      expect(text).not.toContain(ENV_SECRET);
      expect(text).not.toContain(OUTSIDE_SECRET);
      expect(text).not.toContain(DENIED_SECRET);
    }
  });

  it("refuses a Write or Edit outside writable_paths or under deny_paths as a tool result", async () => {
    const s = await serve(
      toolCall("Write", { file_path: join(outside, "new.txt"), content: "x" }),
      toolCall("Write", { file_path: "vault/new.txt", content: "x" }),
      toolCall("Edit", { file_path: join(outside, "secret.txt"), old_string: "OUTSIDE", new_string: "CHANGED" }),
      toolCall("Edit", { file_path: "vault/key.txt", old_string: "DENIED", new_string: "CHANGED" }),
      toolCall("Write", { file_path: "docs/made.txt", content: "made\n" }),
      final({ answer: "done" }),
    );
    const res = await runner(s).run(spec());
    expect(res.status).toBe("completed");
    const results = toolMessages(s, 5);
    expect(results.slice(0, 4).every((r) => r.startsWith("error: refused:"))).toBe(true);
    expect(results[4]).not.toMatch(/^error/);
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
    expect(existsSync(join(workdir, "vault", "new.txt"))).toBe(false);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toContain("OUTSIDE");
    expect(readFileSync(join(workdir, "vault", "key.txt"), "utf8")).toContain("DENIED");
    expect(readFileSync(join(workdir, "docs", "made.txt"), "utf8")).toBe("made\n");
  });

  it("refuses every Bash call before it runs, as a tool result, and the run goes on", async () => {
    const marker = join(workdir, "bash-ran");
    const sandbox = new RecordingSandbox();
    const s = await serve(
      toolCall("Bash", { command: `touch ${marker}; cat ${join(outside, "secret.txt")}` }),
      toolCall("Bash", { command: "echo hi" }),
      final({ answer: "done" }),
    );
    const res = await runner(s, { sandbox }).run(spec());
    expect(res).toMatchObject({ status: "completed", output: { answer: "done" } });
    expect(toolMessages(s, 2)).toEqual([`error: ${BASH_REFUSAL}`, `error: ${BASH_REFUSAL}`]);
    expect(existsSync(marker)).toBe(false);
    expect(sandbox.calls).toHaveLength(0);
    expect(res.transcript).not.toContain(OUTSIDE_SECRET);
  });

  it("refuses a tool the spec does not offer", async () => {
    const s = await serve(toolCall("Write", { file_path: "docs/x.txt", content: "x" }), final({ answer: "done" }));
    const res = await runner(s).run(spec({ tools: [Read, Grep] }));
    expect(res.status).toBe("completed");
    expect(toolMessages(s, 1)[0]).toBe("error: tool Write is not available to this run");
    expect(existsSync(join(workdir, "docs", "x.txt"))).toBe(false);
  });
});

describe("the API key stays out of every output", () => {
  it("is not in a prompt, a request body, the transcript, a tool result, a tool environment or a log line", async () => {
    const logged: string[] = [];
    for (const m of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    }
    const sandbox = new RecordingSandbox();
    const s = await serve(
      toolCall("Read", { file_path: "docs/keyed.txt" }),
      toolCall("Bash", { command: "echo $OPENAI_COMPATIBLE_API_KEY" }),
      toolCall("Grep", { pattern: "key is" }),
      final({ answer: "done" }),
    );
    const res = await runner(s, { sandbox }).run(spec({ prompt: `the prompt mentions ${KEY}`, system_prompt: `sys ${KEY}` }));
    expect(res.status).toBe("completed");
    // The key goes only into the Authorization header.
    expect(s.requests.every((r) => r.headers.authorization === `Bearer ${KEY}`)).toBe(true);
    const outputs = [
      ...s.requests.map((r) => r.body),
      res.transcript,
      JSON.stringify(res),
      ...toolMessages(s, 3),
      ...sandbox.calls.map((c) => JSON.stringify(c)),
      ...logged,
    ];
    expect(sandbox.calls.length).toBeGreaterThan(0);
    for (const text of outputs) expect(text).not.toContain(KEY);
    // The Read did reach the file: its text came back with the key scrubbed.
    expect(toolMessages(s, 3)[0]).toContain("the key is [redacted]");
  });
});
