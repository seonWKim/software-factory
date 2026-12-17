// Design 05-browser: requestRefusal takes the sending page. A page that is not localhost or on browser.allow sends no
// request, read or write, to localhost, a private address or an allow-list host, and no request reaches the factory
// dashboard port.
import { describe, expect, it } from "vitest";
import { readPage } from "../../src/browser/read-page.js";
import { requestRefusal } from "../../src/browser/routing.js";
import { tempDir } from "../helpers/temp-dir.js";
import { fakeBackend, setupOf } from "./fake-backend.js";

const POLICY = { allow: ["docs.example.com"], dashboard_port: 4310 };
const get = (url: string) => ({ url, method: "GET", form_submit: false });
const post = (url: string) => ({ url, method: "POST", form_submit: false });

describe("the sending page", () => {
  it("refuses every request, read or write, from another site to localhost, a private address or an allow-list host", () => {
    for (const r of [get("http://localhost:3000/api/secrets"), post("http://127.0.0.1:5173/delete"), get("http://192.168.1.1/"), get("https://docs.example.com/x"), post("https://api.docs.example.com/save")]) {
      expect(requestRefusal(r, "https://evil.test/page", POLICY), r.url).not.toBeNull();
    }
    expect(requestRefusal(get("http://localhost:3000/"), "https://evil.test/", POLICY)).toMatch(/page outside localhost and the browser\.allow hosts/);
  });

  it("lets a page on localhost or the allow list reach localhost and the allow list, and another site read anything public", () => {
    expect(requestRefusal(post("http://localhost:3000/api"), "http://localhost:3000/", POLICY)).toBeNull();
    expect(requestRefusal(get("https://docs.example.com/x"), "http://localhost:3000/", POLICY)).toBeNull();
    expect(requestRefusal(get("http://localhost:3000/"), "https://docs.example.com/", POLICY)).toBeNull();
    expect(requestRefusal(get("https://cdn.example.net/app.js"), "https://evil.test/", POLICY)).toBeNull();
  });

  it("treats a page with no web URL (about:, data:) as untrusted, and the agent's own navigation (null) as trusted", () => {
    expect(requestRefusal(get("http://localhost:3000/"), "data:text/html,x", POLICY)).not.toBeNull();
    expect(requestRefusal(get("http://localhost:3000/"), null, POLICY)).toBeNull();
  });

  it("lets no request reach the factory dashboard port, from any page or the agent", () => {
    for (const page of [null, "http://localhost:3000/", "https://evil.test/"]) {
      for (const r of [get("http://127.0.0.1:4310/api/v1/items"), post("http://localhost:4310/api/v1/land")]) {
        expect(requestRefusal(r, page, POLICY), `${page} ${r.url}`).toMatch(/dashboard port/);
      }
    }
    expect(requestRefusal(get("http://localhost:4311/"), null, POLICY)).toBeNull();
  });

  it("drops what an outside page sends to localhost, and refuses a redirect from it to localhost", async () => {
    const backend = fakeBackend({ "https://evil.test/": "hi" }, { "https://evil.test/": [get("http://localhost:3000/api/me"), get("https://evil.test/a.css")] });
    expect(await readPage(setupOf(backend), { url: "https://evil.test/", run_dir: tempDir("sf-browser-origin-") })).toMatchObject({ text: "hi" });
    expect(backend.dropped.map((r) => r.url)).toEqual(["http://localhost:3000/api/me"]);
    expect(backend.sent.map((r) => r.url)).toEqual(["https://evil.test/a.css"]);
    const hop = fakeBackend({}, {}, { redirects: { "https://evil.test/r": "http://localhost:3000/admin" } });
    await expect(readPage(setupOf(hop), { url: "https://evil.test/r", run_dir: tempDir("sf-browser-origin-") })).rejects.toThrow(/BLOCKED_BY_CLIENT/);
  });

  it("refuses the agent's own URL on the dashboard port before any page opens", async () => {
    const backend = fakeBackend();
    expect(await readPage(setupOf(backend, [], { dashboard_port: 4310 }), { url: "http://localhost:4310/", run_dir: tempDir("sf-browser-origin-") })).toHaveProperty("refused", expect.stringMatching(/dashboard port/));
    expect(backend.opened).toEqual([]);
  });
});
