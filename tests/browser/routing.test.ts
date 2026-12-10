// Design 05-browser: routing picks the browser per the routing table; before phase 2 (Chrome), localhost and the
// allow list also use headless, and so does any other http or https site, for reads. A write (a request that is not
// GET or HEAD, or a form submit) outside localhost and the allow list is refused until phase 3. An allow-list entry
// covers its host and that host's subdomains.
import { describe, expect, it } from "vitest";
import { readPage } from "../../src/browser/read-page.js";
import { isLocalHost, isWrite, requestRefusal, routeUrl, siteOf } from "../../src/browser/routing.js";
import { tempDir } from "../helpers/temp-dir.js";
import { fakeBackend } from "./fake-backend.js";

const ALLOW = ["docs.example.com"];
const req = (url: string, method = "GET", form_submit = false) => ({ url, method, form_submit });

describe("browser routing", () => {
  it("routes localhost and loopback addresses to headless, writes allowed", () => {
    for (const url of ["http://localhost:3000/", "http://app.localhost/", "http://127.0.0.1:8080/x", "http://[::1]:5173/"]) {
      expect(routeUrl(url, ALLOW), url).toEqual({ browser: "headless", site: "local", writes: true });
    }
  });

  it("routes a browser.allow host to headless, writes allowed, matching the host in any case", () => {
    expect(routeUrl("https://docs.example.com/guide", ALLOW)).toEqual({ browser: "headless", site: "allowed", writes: true });
    expect(routeUrl("https://DOCS.Example.com./guide", ALLOW)).toEqual({ browser: "headless", site: "allowed", writes: true });
  });

  it("routes any other http or https site to headless for reads only", () => {
    expect(routeUrl("https://example.com/", ALLOW)).toEqual({ browser: "headless", site: "other", writes: false });
    expect(routeUrl("http://evil.docs.example.com.attacker.test/", ALLOW)).toEqual({ browser: "headless", site: "other", writes: false });
  });

  it("refuses URLs that are not http or https, or carry credentials", () => {
    for (const url of ["file:///etc/passwd", "ftp://example.com/", "javascript:alert(1)", "not a url", "https://user:pw@example.com/"]) {
      expect(routeUrl(url, ALLOW), url).toHaveProperty("refused");
    }
  });

  it("knows the local hosts", () => {
    expect(isLocalHost("localhost")).toBe(true);
    expect(isLocalHost("127.1.2.3")).toBe(true);
    expect(isLocalHost("localhost.example.com")).toBe(false);
  });
});

describe("browser allow list", () => {
  it("covers an entry's host and that host's subdomains", () => {
    expect(siteOf("example.com", ["example.com"])).toBe("allowed");
    expect(siteOf("sub.example.com", ["example.com"])).toBe("allowed");
    expect(siteOf("a.b.EXAMPLE.com.", ["example.com"])).toBe("allowed");
    expect(routeUrl("https://api.docs.example.com/", ALLOW)).toEqual({ browser: "headless", site: "allowed", writes: true });
  });

  it("covers nothing else: not a parent, not a look-alike, not a host that only ends in the same letters", () => {
    expect(siteOf("example.com", [])).toBe("other");
    expect(siteOf("example.com", ["docs.example.com"])).toBe("other");
    expect(siteOf("badexample.com", ["example.com"])).toBe("other");
    expect(siteOf("example.com.attacker.test", ["example.com"])).toBe("other");
    expect(siteOf("example.com", [""])).toBe("other");
  });
});

describe("browser site policy", () => {
  it("counts every method but GET and HEAD, and any form submit, as a write", () => {
    expect(isWrite(req("https://x.test/"))).toBe(false);
    expect(isWrite(req("https://x.test/", "head"))).toBe(false);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(isWrite(req("https://x.test/", m)), m).toBe(true);
    expect(isWrite(req("https://x.test/?q=1", "GET", true))).toBe(true);
  });

  it("refuses a write outside localhost and the allow list, a GET form submit included", () => {
    expect(requestRefusal(req("https://example.com/form", "POST"), ALLOW)).toMatch(/refused.*localhost and the browser\.allow hosts/);
    expect(requestRefusal(req("https://example.com/search?q=x", "GET", true), ALLOW)).toMatch(/form submit/);
  });

  it("lets a write to localhost, an allowed host or its subdomain, and any read, through", () => {
    expect(requestRefusal(req("http://localhost:3000/api", "POST"), ALLOW)).toBeNull();
    expect(requestRefusal(req("https://docs.example.com/save", "PUT"), ALLOW)).toBeNull();
    expect(requestRefusal(req("https://v2.docs.example.com/search?q=x", "GET", true), ALLOW)).toBeNull();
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
