// Design 05-browser, 09-api-registry: the browser capability is declared once in src/api/, with its schema and permission.
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BROWSER } from "../../src/api/capabilities/browser.js";
import { DECLARATIONS, REGISTRY } from "../../src/api/index.js";
import { fakeBackend } from "./fake-backend.js";

const read = () => REGISTRY.capabilities.find((c) => c.id === "browser.read")!;
const ctx = (browser: unknown) => ({ d: { settings: { browser } } }) as never;

describe("browser capability", () => {
  it("is declared once, in src/api/, owner only, with its input and output schema", () => {
    expect(DECLARATIONS.filter((c) => c.id.startsWith("browser."))).toEqual([...BROWSER]);
    expect(DECLARATIONS.filter((c) => c.id === "browser.read")).toHaveLength(1);
    const c = read();
    expect(c).toMatchObject({ area: "browser", permission: "owner", method: "POST", path: "/api/v1/browser/read" });
    expect(JSON.stringify(c.input)).toContain("url");
    for (const field of ["url", "status", "site", "text"]) expect(JSON.stringify(c.output)).toContain(field);
  });

  it("reads a page through the selected backend in its own run folder, removed after", async () => {
    const backend = fakeBackend({ "http://localhost:3000/": "Hello" });
    const answer = await read().run(ctx({ backend, allow: [] }), { url: "http://localhost:3000/" });
    expect(answer).toEqual({ url: "http://localhost:3000/", status: 200, site: "local", text: "Hello" });
    const run_dir = backend.opened[0]!.run_dir;
    expect(() => readdirSync(run_dir)).toThrow();
  });

  it("refuses with 404 while browser.backend is none, and 400 for a URL routing refuses", async () => {
    expect(await read().run(ctx(null), { url: "http://localhost/" })).toMatchObject({ status: 404, error: expect.stringMatching(/browser\.backend/) });
    expect(await read().run(ctx({ backend: fakeBackend(), allow: [] }), { url: "file:///etc/passwd" })).toMatchObject({ status: 400 });
  });
});
