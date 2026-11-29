import { describe, expect, it } from "vitest";
import { FallbackRunner } from "../src/core/fallback-runner.js";
import { AGENT_FAILED, MAX_TOOL_ROUNDS } from "../src/impl/runner/openai-compatible-runner.js";
import { PROVIDER_SETUP } from "../src/interfaces/agent-runner.js";
import { waitFor } from "./helpers/fakes/config.js";
import { final, runner, serve, spec, toolCall, useFakeServers, useWorkdir } from "./helpers/openai-compatible-runner-fixtures.js";

useFakeServers();
useWorkdir();

describe("loop limits, timeout and abort", () => {
  it(`past ${MAX_TOOL_ROUNDS} tool rounds the run ends failed with agent_failed`, async () => {
    const script = Array.from({ length: MAX_TOOL_ROUNDS + 1 }, () => toolCall("Read", { file_path: "docs/notes.txt" }));
    const s = await serve(...script, final({ answer: "never" }));
    const res = await runner(s).run(spec());
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(new RegExp(`^${AGENT_FAILED}:`));
    expect(s.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
  });

  it(`${MAX_TOOL_ROUNDS} tool rounds then an answer completes`, async () => {
    const script = Array.from({ length: MAX_TOOL_ROUNDS }, () => toolCall("Glob", { pattern: "docs/*.txt" }));
    const s = await serve(...script, final({ answer: "ok" }));
    const res = await runner(s).run(spec());
    expect(res).toMatchObject({ status: "completed", output: { answer: "ok" } });
  });

  it("timeout_ms ends the run timed_out at that time and cancels the in-flight request", async () => {
    const s = await serve({ hang: true });
    const started = Date.now();
    const res = await runner(s).run(spec({ timeout_ms: 300 }));
    const took = Date.now() - started;
    expect(res.status).toBe("timed_out");
    expect(took).toBeGreaterThanOrEqual(290);
    expect(took).toBeLessThan(5_000);
    await waitFor(() => s.requests[0]?.cancelled === true, "the request to be cancelled");
  });

  it("an AbortSignal fired mid-run ends the run aborted and cancels the in-flight request", async () => {
    const s = await serve(toolCall("Read", { file_path: "docs/notes.txt" }), { hang: true });
    const ac = new AbortController();
    const done = runner(s).run(spec({ signal: ac.signal }));
    await waitFor(() => s.requests.length === 2, "the second request");
    ac.abort();
    const res = await done;
    expect(res.status).toBe("aborted");
    await waitFor(() => s.requests[1]!.cancelled, "the request to be cancelled");
  });

  it("an already aborted signal makes no model call", async () => {
    const s = await serve(final({ answer: "x" }));
    const ac = new AbortController();
    ac.abort();
    expect((await runner(s).run(spec({ signal: ac.signal }))).status).toBe("aborted");
    expect(s.requests).toHaveLength(0);
  });
});

describe("errors and usage", () => {
  it("HTTP 429 with Retry-After gives rate_limited with reset_at, and no retry", async () => {
    const now = Date.parse("2026-11-07T10:00:00.000Z");
    const s = await serve({ status: 429, headers: { "retry-after": "30" }, body: {} }, final({ answer: "x" }));
    const res = await runner(s, { now: () => now }).run(spec());
    expect(res.status).toBe("rate_limited");
    expect(res.reset_at).toBe("2026-11-07T10:00:30.000Z");
    expect(s.requests).toHaveLength(1);
  });

  it("HTTP 429 with no Retry-After gives rate_limited with no reset_at", async () => {
    const s = await serve({ status: 429, body: {} });
    const res = await runner(s).run(spec());
    expect(res.status).toBe("rate_limited");
    expect(res.reset_at).toBeUndefined();
  });

  it("a 429 insufficient_quota is failed with code provider_setup and the provider's message, not rate_limited", async () => {
    const s = await serve({
      status: 429,
      headers: { "retry-after": "30" },
      body: { error: { message: "You exceeded your current quota", code: "insufficient_quota" } },
    }, final({ answer: "x" }));
    const res = await runner(s).run(spec());
    expect(res).toMatchObject({ status: "failed", code: PROVIDER_SETUP });
    expect(res.error).toContain("You exceeded your current quota");
    expect(res.reset_at).toBeUndefined();
    expect(s.requests).toHaveLength(1);
  });

  it("the fallback chain moves on from a provider_setup member, which made no output", async () => {
    const s = await serve({ status: 401, body: { error: { message: "Incorrect API key provided", code: "invalid_api_key" } } });
    const next = { run: async () => ({ status: "completed" as const, output: { answer: "y" }, transcript: "", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } }) };
    const res = await new FallbackRunner([{ name: "openai-compatible", impl: runner(s) }, { name: "next", impl: next }]).run(spec());
    expect(res).toMatchObject({ status: "completed", served_by: "next" });
    expect(res.code).toBeUndefined();
    expect(res.fallbacks?.[0]?.reason).toContain("provider_setup");
  });

  it("a chain whose last member also fails with provider_setup keeps the code", async () => {
    const setup = { status: 404, body: { error: { message: "The model does not exist", code: "model_not_found" } } };
    const s = await serve(setup, setup);
    const res = await new FallbackRunner([{ name: "a", impl: runner(s) }, { name: "b", impl: runner(s) }]).run(spec());
    expect(res).toMatchObject({ status: "failed", code: PROVIDER_SETUP, served_by: "b" });
    expect(res.error).toContain("The model does not exist");
  });

  it("any other error gives failed, with no retry", async () => {
    for (const bad of [{ status: 500, body: { error: "boom" } }, { status: 400, body: {} }, { destroy: true as const }, { status: 200, body: "not json" }]) {
      const s = await serve(bad, final({ answer: "x" }));
      const res = await runner(s).run(spec());
      expect(res.status, JSON.stringify(bad)).toBe("failed");
      expect(s.requests).toHaveLength(1);
    }
  });

  it("usage sums tokens over every call; usage.model is the model the response reports", async () => {
    const s = await serve(
      toolCall("Read", { file_path: "docs/notes.txt" }, { prompt_tokens: 100, completion_tokens: 10, model: "served-a" }),
      toolCall("Grep", { pattern: "answer" }, { prompt_tokens: 200, completion_tokens: 20, model: "served-a" }),
      final({ answer: "42" }, { prompt_tokens: 300, completion_tokens: 30, model: "served-b" }),
    );
    const res = await runner(s).run(spec());
    expect(res.usage).toMatchObject({ input_tokens: 600, output_tokens: 60, cost_usd: null, model: "served-b" });
  });

  it("usage also counts the calls of a run that then fails", async () => {
    const s = await serve(toolCall("Read", { file_path: "docs/notes.txt" }, { prompt_tokens: 5, completion_tokens: 2 }), { status: 500, body: {} });
    const res = await runner(s).run(spec());
    expect(res.status).toBe("failed");
    expect(res.usage).toMatchObject({ input_tokens: 5, output_tokens: 2 });
  });
});
