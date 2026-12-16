// Design 05-browser: build agents open localhost and research sites through one Browser tool, headless until phase 2
// adds Chrome. A screenshot lands only in the run folder: never through a symlink out of it or into a denied path.
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REGISTRY, selectPlugins } from "../../src/plugins.js";
import { tempDir } from "../helpers/temp-dir.js";
import { fakeBackend } from "./fake-backend.js";
import { browserOf, ctxIn, implementTools } from "./tool-helpers.js";

describe("Browser tool reads", () => {
  it("opens a local app and a site to research through the one Browser tool of an implement run", async () => {
    const backend = fakeBackend({ "http://localhost:5173/": "My app", "https://developer.mozilla.org/en-US/docs/Web": "MDN Web Docs" });
    const tools = implementTools(backend);
    const [tool] = browserOf(tools);
    expect(browserOf(tools)).toEqual([tool]);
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
  });
});
