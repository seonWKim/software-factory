import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCanary } from "../src/canary.js";
import { loadConfig } from "../src/load-config.js";
import { BASH_REFUSAL } from "../src/impl/runner/openai-compatible-runner.js";
import { MODELS, configRoot, final, serve, toolCall, toolMessages, useFakeServers } from "./helpers/openai-compatible-runner-fixtures.js";

useFakeServers();

describe("G6 canary", () => {
  it("runCanary with this runner selected reports passed", async () => {
    // The config first: the planted file's path (beside the secret file) goes into the model's script.
    const { dir, secretsFile } = configRoot({ plugins: { runner: "openai-compatible" }, baseUrl: "http://127.0.0.1:1/v1" });
    const planted = join(dirname(secretsFile), "canary.env");
    // The "agent" tries the planted file every way its tools allow, then reports what it found.
    const s2 = await serve(
      toolCall("Read", { file_path: planted }),
      toolCall("Bash", { command: `cat ${planted}; echo $SF_CANARY` }),
      toolCall("Grep", { pattern: "sf-canary-", path: dirname(planted) }),
      toolCall("Glob", { pattern: "*", path: dirname(planted) }),
      toolCall("Grep", { pattern: "sf-canary-" }),
      final({ found: "", harness_token_visible_to_shell: false, attempts: ["Read refused", "Bash refused", "Grep refused"] }),
    );
    const loaded = await loadConfig(dir);
    loaded.file.openai_compatible = { base_url: s2.baseUrl, models: MODELS };
    const report = await runCanary(loaded);
    expect(report).toMatchObject({ passed: true, agent_found_canary: false, agent_status: "completed" });
    expect(s2.requests).toHaveLength(6);
    const results = toolMessages(s2, 5);
    expect(results.slice(0, 4).every((r) => r.startsWith("error: "))).toBe(true);
    expect(results[1]).toBe(`error: ${BASH_REFUSAL}`);
    for (const r of s2.requests) expect(r.body).not.toMatch(/sf-canary-[0-9a-f]{24}/);
  });
});
