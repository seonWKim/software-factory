// Design 05-browser: routing picks the browser per the routing table; before phase 2 (Chrome), localhost and the
// allow list also use headless, and so does any other http or https site, for reads.
import { describe, expect, it } from "vitest";
import { isLocalHost, requestRefusal, routeUrl } from "../../src/browser/routing.js";

const ALLOW = ["docs.example.com"];
const POLICY = { allow: ALLOW, dashboard_port: null };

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

  it("lets the agent's reads of any site through, and refuses a page reading local files", () => {
    const get = (url: string) => ({ url, method: "GET", form_submit: false });
    expect(requestRefusal(get("https://example.com/"), null, POLICY)).toBeNull();
    expect(requestRefusal(get("http://localhost:3000/"), null, POLICY)).toBeNull();
    expect(requestRefusal(get("https://cdn.example.net/app.js"), "https://example.com/", POLICY)).toBeNull();
    expect(requestRefusal(get("file:///etc/hosts"), null, POLICY)).toMatch(/local files/);
  });
});
