// Design 05-browser: build agents open localhost and research sites through one Browser tool, headless until phase 2
// adds Chrome; with browser.backend none, no Browser tool is offered.
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPage } from "../../src/browser/read-page.js";
import { browserConfig } from "../../src/core/config.js";
import { headlessBackend } from "../../src/impl/browser/headless.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { REGISTRY, selectPlugins } from "../../src/plugins.js";
import { NoOpSandbox } from "../../src/impl/sandbox/noop-sandbox.js";
import type { SandboxHandle } from "../../src/shared/sandbox.js";
import { guardPolicy } from "../../src/shared/tools/policy.js";
import type { ToolContext, ToolSpec } from "../../src/shared/tools/types.js";
import { NOT_GRANTED, ToolGate, bridgedTools, harnessTools } from "../../src/impl/runner/tool-bridge.js";
import type { ToolBroker } from "../../src/shared/tool-broker.js";
import type { RunId, WorkItemId } from "../../src/shared/types.js";
import implementRole from "../../src/worker/roles/implement.role.js";
import { toolsNamed } from "../../src/worker/support.js";
import { GRANT_TOOLS, TOOLS, browserTool } from "../../src/worker/tools/index.js";
import { cleanScanner } from "../helpers/fakes/config.js";
import { tempDir } from "../helpers/temp-dir.js";
import { type FakeBackend, fakeBackend } from "./fake-backend.js";

/** A tool context in `workdir`; the NoOp sandbox only resolves paths (checkPath), no browser is started. */
const ctxIn = (workdir: string, deny_paths: string[] = []): ToolContext => ({
  sandbox: new NoOpSandbox(workdir),
  handle: { workdir } as SandboxHandle,
  policy: guardPolicy({ workdir, deny_paths, writable_paths: [], env_allowlist: {} }),
});

const browserOf = (tools: readonly ToolSpec[]) => tools.filter((t) => t.name === "Browser");
/** The implement role's tools as roleSpec builds them, with `backend` selected (or none). */
const implementTools = (backend: FakeBackend | null) =>
  toolsNamed(implementRole.tools ?? [], backend === null ? null : (ask) => readPage({ backend, allow: [] }, ask));

describe("Browser tool", () => {
  it("opens a local app and a site to research through the one Browser tool of an implement run", async () => {
    const backend = fakeBackend({ "http://localhost:5173/": "My app", "https://developer.mozilla.org/en-US/docs/Web": "MDN Web Docs" });
    const tools = implementTools(backend);
    const [tool] = browserOf(tools);
    expect(tool).toBeDefined();
    expect(browserOf(tools)).toHaveLength(1);
    expect(tool!.capability).toBe("read");
    const workdir = tempDir("sf-browser-tool-");
    const local = await tool!.run({ url: "http://localhost:5173/" }, ctxIn(workdir));
    expect(local).toMatchObject({ ok: true, content: expect.stringContaining("My app") });
    const site = await tool!.run({ url: "https://developer.mozilla.org/en-US/docs/Web", screenshot: "mdn.png" }, ctxIn(workdir));
    expect(site).toMatchObject({ ok: true, content: expect.stringContaining("MDN Web Docs") });
    expect(site).toMatchObject({ content: expect.stringContaining("Screenshot: mdn.png") });
    expect(existsSync(join(workdir, "mdn.png"))).toBe(true);
    expect(backend.opened.map((o) => o.run_dir)).toEqual([workdir, workdir]);
    expect(backend.closed).toBe(2);
  });

  it("refuses a URL the routing refuses and a screenshot outside the run folder, opening nothing", async () => {
    const backend = fakeBackend();
    const [tool] = browserOf(implementTools(backend));
    const workdir = tempDir("sf-browser-tool-");
    expect(await tool!.run({ url: "file:///etc/passwd" }, ctxIn(workdir))).toMatchObject({ ok: false, error: expect.stringMatching(/only http and https/) });
    expect(await tool!.run({ url: "https://example.com/", screenshot: "../x.png" }, ctxIn(workdir))).toMatchObject({ ok: false, error: expect.stringMatching(/outside the workdir/) });
    expect(backend.opened).toEqual([]);
  });

  it("refuses a screenshot through a symlink that leaves the run folder, or into a denied path, writing nothing", async () => {
    const backend = fakeBackend();
    const [tool] = browserOf(implementTools(backend));
    const workdir = tempDir("sf-browser-tool-");
    const elsewhere = tempDir("sf-browser-elsewhere-");
    symlinkSync(elsewhere, join(workdir, "shots"));
    const viaLink = await tool!.run({ url: "http://localhost:3000/", screenshot: "shots/x.png" }, ctxIn(workdir));
    expect(viaLink).toMatchObject({ ok: false, error: expect.stringMatching(/outside the workdir/) });
    expect(existsSync(join(elsewhere, "x.png"))).toBe(false);
    mkdirSync(join(workdir, "vault"));
    const denied = await tool!.run({ url: "http://localhost:3000/", screenshot: "vault/x.png" }, ctxIn(workdir, [join(workdir, "vault")]));
    expect(denied).toMatchObject({ ok: false, error: expect.stringMatching(/denied path/) });
    expect(backend.opened).toEqual([]);
  });

  it("is backed by the headless plugin, the one browser registered before phase 2", () => {
    expect(Object.keys(REGISTRY.browser.plugins)).toContain("headless");
    expect(REGISTRY.browser.interface).toBe("Browser");
    expect(selectPlugins(REGISTRY, { store: { type: "sqlite" }, browser: { backend: "headless" } }).browser).toBe("headless");
    expect(headlessBackend({ clock: new FakeClock() })).toHaveProperty("open");
  });

  it("offers no Browser tool while browser.backend is none or left out", () => {
    // With no backend the implement role's tools are exactly its other names, in order, as before Browser.
    const without = (implementRole.tools ?? []).filter((n) => n !== "Browser");
    expect(implementTools(null).map((t) => t.name)).toEqual(without);
    expect(browserOf(TOOLS)).toEqual([]);
    expect(TOOLS.map((t) => t.name)).toContain("Browse");
    expect(Object.keys(GRANT_TOOLS)).not.toContain("Browser");
    for (const raw of [{}, { browser: {} }, { browser: { backend: "none" } }]) {
      expect(browserConfig(raw).backend, JSON.stringify(raw)).toBeNull();
      expect(selectPlugins(REGISTRY, { store: { type: "sqlite" }, ...raw }).browser).toBeUndefined();
    }
    expect(browserConfig({ browser: { backend: "headless", allow: ["example.com"] } })).toEqual({ backend: "headless", allow: ["example.com"] });
    expect(() => browserConfig({ browser: { allow: "example.com" } })).toThrow(/browser.allow must be a list/);
  });

  it("reaches the harness only through the tool bridge, as a read-only tool; a write-capable Browser is refused", async () => {
    const backend = fakeBackend({ "http://localhost:3000/": "Local" });
    const tools = implementTools(backend);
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
