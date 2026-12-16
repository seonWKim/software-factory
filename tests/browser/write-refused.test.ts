// Design 05-browser: a write (a request that is not GET or HEAD, or a form submit) outside localhost and the allow list
// is refused until phase 3; a write to localhost or an allow-list host, from such a page, goes through.
import { describe, expect, it } from "vitest";
import { readPage } from "../../src/browser/read-page.js";
import { isWrite, requestRefusal } from "../../src/browser/routing.js";
import { tempDir } from "../helpers/temp-dir.js";
import { fakeBackend, setupOf } from "./fake-backend.js";

const ALLOW = ["docs.example.com"];
const POLICY = { allow: ALLOW, dashboard_port: null };
const req = (url: string, method = "GET", form_submit = false) => ({ url, method, form_submit });

describe("browser writes", () => {
  it("counts every method but GET and HEAD, and any form submit, as a write", () => {
    expect(isWrite(req("https://x.test/"))).toBe(false);
    expect(isWrite(req("https://x.test/", "head"))).toBe(false);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(isWrite(req("https://x.test/", m)), m).toBe(true);
    expect(isWrite(req("https://x.test/?q=1", "GET", true))).toBe(true);
  });

  it("refuses a write outside localhost and the allow list, a GET form submit included", () => {
    expect(requestRefusal(req("https://example.com/form", "POST"), "https://example.com/", POLICY)).toMatch(/refused.*localhost and the browser\.allow hosts/);
    expect(requestRefusal(req("https://example.com/search?q=x", "GET", true), "https://example.com/", POLICY)).toMatch(/form submit/);
    expect(requestRefusal(req("https://example.com/form", "POST"), "http://localhost:3000/", POLICY)).toMatch(/refused/);
  });

  it("lets a write to localhost or an allowed host through from a page on them", () => {
    expect(requestRefusal(req("http://localhost:3000/api", "POST"), "http://localhost:3000/", POLICY)).toBeNull();
    expect(requestRefusal(req("https://docs.example.com/save", "PUT"), "https://docs.example.com/", POLICY)).toBeNull();
    expect(requestRefusal(req("https://v2.docs.example.com/search?q=x", "GET", true), "http://localhost:3000/", POLICY)).toBeNull();
  });

  it("drops the writes a page makes to another site, and sends its reads", async () => {
    const backend = fakeBackend({ "https://example.com/": "hi" }, {
      "https://example.com/": [req("https://example.com/track", "POST"), req("https://cdn.example.net/app.js")],
    });
    const read = await readPage(setupOf(backend, ALLOW), { url: "https://example.com/", run_dir: tempDir("sf-browser-write-") });
    expect(read).toMatchObject({ site: "other", text: "hi" });
    expect(backend.dropped.map((r) => r.url)).toEqual(["https://example.com/track"]);
    expect(backend.sent.map((r) => r.url)).toEqual(["https://cdn.example.net/app.js"]);
  });
});
