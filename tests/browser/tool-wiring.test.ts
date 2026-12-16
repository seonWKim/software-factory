// Design 05-browser: the Browser tool reaches implement runs through roleSpec only when a backend is selected, and only
// through the tool bridge, as a read-only tool; Browse, schedule.browse and GRANT_TOOLS are unchanged.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NOT_GRANTED, ToolGate, bridgedTools, harnessTools } from "../../src/impl/runner/tool-bridge.js";
import type { ToolBroker } from "../../src/shared/tool-broker.js";
import type { RunId, WorkItemId } from "../../src/shared/types.js";
import implementRole from "../../src/worker/roles/implement.role.js";
import { GRANT_TOOLS, TOOLS, browserTool } from "../../src/worker/tools/index.js";
import { cleanScanner } from "../helpers/fakes/config.js";
import { tempDir } from "../helpers/temp-dir.js";
import { fakeBackend } from "./fake-backend.js";
import { browserOf, ctxIn, implementTools } from "./tool-helpers.js";

describe("Browser tool wiring", () => {
  it("is named by the implement role and built by roleSpec from the worker deps' backend", () => {
    expect(implementRole.tools).toContain("Browser");
    expect(readFileSync("src/worker/runner.ts", "utf8")).toMatch(/toolsNamed\(role\.tools, this\.d\.browser \?\? null\)/);
    expect(browserOf(implementTools(fakeBackend()))).toHaveLength(1);
    expect(browserOf(implementTools(null))).toEqual([]);
  });

  it("leaves Browse, schedule.browse and GRANT_TOOLS as they were", () => {
    expect(TOOLS.map((t) => t.name)).toContain("Browse");
    expect(browserOf(TOOLS)).toEqual([]);
    expect(Object.keys(GRANT_TOOLS)).not.toContain("Browser");
  });

  it("reaches the harness only through the tool bridge, as a read-only tool; a write-capable Browser is refused", async () => {
    const tools = implementTools(fakeBackend({ "http://localhost:3000/": "Local" }));
    expect(harnessTools(tools).map((t) => t.name)).not.toContain("Browser");
    expect(bridgedTools(tools).map((t) => t.name)).toEqual(["Browser"]);
    const broker: ToolBroker = { listTools: () => [], allTools: () => [], call: async () => ({ ok: false, error_code: "x", message: "x" }) };
    const spec = { run_id: "run_b" as RunId, work_item_id: "wi_b" as WorkItemId, lease_token: 1, tool_grants: [], signal: new AbortController().signal };
    const workdir = tempDir("sf-browser-bridge-");
    const read = new ToolGate({ broker, scanner: cleanScanner }, spec, [], { tools: bridgedTools(tools), ctx: ctxIn(workdir) });
    expect(read.list()).toMatchObject([{ name: "Browser", read_only: true }]);
    expect(await read.call("Browser", { url: "http://localhost:3000/" })).toMatchObject({ ok: true });
    const writer = { ...browserTool(async () => ({ refused: "never" })), capability: "write" as const };
    const write = new ToolGate({ broker, scanner: cleanScanner }, spec, [], { tools: [writer], ctx: ctxIn(workdir) });
    expect(write.list()).toEqual([]);
    expect(await write.call("Browser", { url: "http://localhost:3000/" })).toMatchObject({ ok: false, error_code: NOT_GRANTED });
  });
});
