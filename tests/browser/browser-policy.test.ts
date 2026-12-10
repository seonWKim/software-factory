// Design 05-browser: a write (a request that is not GET or HEAD, or a form submit) outside localhost and the allow list
// is refused until phase 3; reads anywhere on the web go through.
import { describe, expect, it } from "vitest";
import { readPage } from "../../src/browser/read-page.js";
import { isWrite, requestRefusal } from "../../src/browser/routing.js";
import { tempDir } from "../helpers/temp-dir.js";
import { fakeBackend } from "./fake-backend.js";

const ALLOW = ["intranet.example.com"];
const req = (url: string, method = "GET", form_submit = false) => ({ url, method, form_submit });

describe("browser site policy", () => {
  it("counts every method but GET and HEAD, and any form submit, as a write", () => {
    expect(isWrite(req("https://x.test/"))).toBe(false);
    expect(isWrite(req("https://x.test/", "head"))).toBe(false);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(isWrite(req("https://x.test/", m)), m).toBe(true);
    expect(isWrite(req("https://x.test/?q=1", "GET", true))).toBe(true);
  });

  it("refuses a write outside localhost and the allow list", () => {
    expect(requestRefusal(req("https://example.com/form", "POST"), ALLOW)).toMatch(/refused.*localhost and the browser\.allow hosts/);
    expect(requestRefusal(req("https://example.com/search?q=x", "GET", true), ALLOW)).toMatch(/form submit/);
  });

  it("lets a write to localhost or an allowed host, and any read, through", () => {
    expect(requestRefusal(req("http://localhost:3000/api", "POST"), ALLOW)).toBeNull();
    expect(requestRefusal(req("https://intranet.example.com/save", "PUT"), ALLOW)).toBeNull();
    expect(requestRefusal(req("https://example.com/"), ALLOW)).toBeNull();
  });

  it("refuses a page reading local files", () => {
    expect(requestRefusal(req("file:///etc/hosts"), ALLOW)).toMatch(/local files/);
  });

  it("drops the writes a page makes to another site, and sends the ones to localhost", async () => {
    const backend = fakeBackend({ "https://example.com/": "hi" }, {
      "https://example.com/": [req("https://example.com/track", "POST"), req("http://localhost:3000/hook", "POST"), req("https://cdn.example.net/app.js")],
    });
    const read = await readPage({ backend, allow: ALLOW }, { url: "https://example.com/", run_dir: tempDir("sf-browser-policy-") });
    expect(read).toMatchObject({ site: "other", text: "hi" });
    expect(backend.dropped.map((r) => r.url)).toEqual(["https://example.com/track"]);
    expect(backend.sent.map((r) => r.url)).toEqual(["http://localhost:3000/hook", "https://cdn.example.net/app.js"]);
  });
});
