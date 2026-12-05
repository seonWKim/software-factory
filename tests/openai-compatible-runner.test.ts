import { describe, expect, it } from "vitest";
import { Plugins } from "../src/plugin-set.js";
import { loadConfig } from "../src/load-config.js";
import { FallbackLLM } from "../src/core/fallback-llm.js";
import { FallbackRunner } from "../src/core/fallback-runner.js";
import { Glob, Grep, Read } from "../src/worker/tools/index.js";
import { type ToolSpec } from "../src/shared/tools/types.js";
import { WRITE_TOOLS } from "../src/worker/index.js";
import { INVALID_OUTPUT, OpenAICompatibleRunner } from "../src/impl/runner/openai-compatible-runner.js";
import { NoOpSandbox } from "../src/impl/sandbox/noop-sandbox.js";
import { toolsNotExposedMessage } from "../src/interfaces/agent-runner.js";
import type { SecretName } from "../src/shared/secret-store.js";
import { REGISTRY } from "../src/plugins.js";
import { ANSWER_SCHEMA, body, configRoot, final, runner, serve, spec, useFakeServers, useWorkdir } from "./helpers/openai-compatible-runner-fixtures.js";

// Issue #194 (phase 4 of #163): the `openai-compatible` AgentRunner. Its tool loop runs against the fake
// OpenAI server. Setup is in helpers/openai-compatible-runner-fixtures.ts; the tool, loop, worker and canary
// tests are in openai-compatible-runner-{tools,loops,worker,canary}.test.ts.

useFakeServers();
useWorkdir();

describe("registration", () => {
  it("is a runner plugin named openai-compatible, not the default, declaring only OPENAI_COMPATIBLE_API_KEY", () => {
    expect(Object.keys(REGISTRY.runner.plugins)).toContain("openai-compatible");
    expect(REGISTRY.runner.defaults.fallback).toBe("claude-code");
    expect(Object.values(REGISTRY.runner.defaults.platforms)).not.toContain("openai-compatible");
    expect(REGISTRY.runner.secrets["openai-compatible"]!.map((d) => d.name)).toEqual(["OPENAI_COMPATIBLE_API_KEY"]);
  });

  it("a config with runner claude-code and llm claude-cli loads without error", async () => {
    const loaded = await loadConfig(configRoot({ plugins: { runner: "claude-code", llm: "claude-cli" } }).dir);
    expect(loaded.plugins.runner).toBe("claude-code");
    expect(loaded.plugins.llm).toBe("claude-cli");
  });

  it("a config with runner openai-compatible loads, selected by name", async () => {
    const loaded = await loadConfig(configRoot({ plugins: { runner: "openai-compatible" }, baseUrl: "http://127.0.0.1:1/v1" }).dir);
    expect(loaded.plugins.runner).toBe("openai-compatible");
  });

  it("a chain (claude primary, openai-compatible secondary) builds fallback composites and declares both members' secrets", async () => {
    const plugins = { runner: ["claude-code", "openai-compatible"], llm: ["claude-cli", "openai-compatible"] };
    const loaded = await loadConfig(configRoot({ plugins, baseUrl: "http://127.0.0.1:1/v1" }).dir);
    expect(loaded.plugins.runners).toEqual(["claude-code", "openai-compatible"]);
    const p = new Plugins(loaded);
    const secrets = await p.secrets();
    expect(await secrets.get("OPENAI_COMPATIBLE_API_KEY" as SecretName)).not.toBeNull();
    expect(await p.runner(new NoOpSandbox(loaded.stateDir), secrets)).toBeInstanceOf(FallbackRunner);
    expect(await p.llm(secrets)).toBeInstanceOf(FallbackLLM);
  });

  it("a single runner is built bare, without a chain", async () => {
    const loaded = await loadConfig(configRoot({ plugins: { runner: ["openai-compatible"] }, baseUrl: "http://127.0.0.1:1/v1" }).dir);
    const p = new Plugins(loaded);
    expect(await p.runner(new NoOpSandbox(loaded.stateDir), await p.secrets())).toBeInstanceOf(OpenAICompatibleRunner);
  });
});

describe("refusals before any model call", () => {
  it("reports exposes_tools false and fails a run with tool_grants, with no model call", async () => {
    const s = await serve(final({ answer: "x" }));
    const r = runner(s);
    expect(r.exposes_tools).toBe(false);
    const res = await r.run(spec({ tool_grants: ["github.read_issue"] }));
    expect(res.status).toBe("failed");
    expect(res.error).toBe(toolsNotExposedMessage(["github.read_issue"]));
    expect(s.requests).toHaveLength(0);
  });

  it("fails a run when the openai_compatible block is missing, with no model call", async () => {
    const s = await serve(final({ answer: "x" }));
    const res = await runner(s, { config: null }).run(spec());
    expect(res.status).toBe("failed");
    expect(res.error).toMatch(/openai_compatible block is missing/);
    expect(s.requests).toHaveLength(0);
  });
});

describe("the request", () => {
  it("lists exactly spec.tools, by name, in spec order, and uses the class's model name", async () => {
    for (const tools of [[Grep, Read] as ToolSpec[], [...WRITE_TOOLS], [Read, Glob, Grep]]) {
      const s = await serve(final({ answer: "x" }));
      const res = await runner(s).run(spec({ tools }));
      expect(res.status).toBe("completed");
      const b = body(s, 0);
      expect(b.tools!.map((t) => t.function.name)).toEqual(tools.map((t) => t.name));
      expect(b.model).toBe("m-standard");
    }
  });

  it("sends the system prompt and the prompt, with the schema the answer must match", async () => {
    const s = await serve(final({ answer: "x" }));
    await runner(s).run(spec({ system_prompt: "SYS-TEXT", prompt: "USER-TEXT" }));
    const [sys, user] = body(s, 0).messages;
    expect(sys).toMatchObject({ role: "system" });
    expect(sys!.content).toContain("SYS-TEXT");
    expect(sys!.content).toContain(JSON.stringify(ANSWER_SCHEMA));
    expect(user).toEqual({ role: "user", content: "USER-TEXT" });
  });
});

describe("the final answer", () => {
  it("not JSON: completed with no output and an invalid_output error", async () => {
    const s = await serve(final("I think the answer is 42."));
    const res = await runner(s).run(spec());
    expect(res.status).toBe("completed");
    expect(res.output).toBeNull();
    expect(res.error).toMatch(new RegExp(`^${INVALID_OUTPUT}: .*not JSON`));
  });

  it("JSON that does not match output_schema: completed with no output and an invalid_output error", async () => {
    const s = await serve(final({ answer: 42, extra: true }));
    const res = await runner(s).run(spec());
    expect(res.status).toBe("completed");
    expect(res.output).toBeNull();
    expect(res.error).toMatch(new RegExp(`^${INVALID_OUTPUT}: .*does not match`));
  });

  it("accepts JSON inside one code fence", async () => {
    const s = await serve(final('```json\n{"answer":"fenced"}\n```'));
    expect((await runner(s).run(spec())).output).toEqual({ answer: "fenced" });
  });
});
