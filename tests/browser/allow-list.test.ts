// Design 05-browser: an allow-list entry covers its host and that host's subdomains, and nothing else.
import { describe, expect, it } from "vitest";
import { requestRefusal, routeUrl, siteOf } from "../../src/browser/routing.js";

describe("browser allow list", () => {
  it("covers an entry's host and that host's subdomains, in any case", () => {
    expect(siteOf("example.com", ["example.com"])).toBe("allowed");
    expect(siteOf("sub.example.com", ["example.com"])).toBe("allowed");
    expect(siteOf("a.b.EXAMPLE.com.", ["example.com"])).toBe("allowed");
    expect(routeUrl("https://api.docs.example.com/", ["docs.example.com"])).toEqual({ browser: "headless", site: "allowed", writes: true });
    const post = { url: "https://v2.docs.example.com/save", method: "POST", form_submit: false };
    expect(requestRefusal(post, "https://docs.example.com/", { allow: ["docs.example.com"], dashboard_port: null })).toBeNull();
  });

  it("covers nothing else: not a parent, not a look-alike, not a host that only ends in the same letters", () => {
    expect(siteOf("example.com", [])).toBe("other");
    expect(siteOf("example.com", ["docs.example.com"])).toBe("other");
    expect(siteOf("badexample.com", ["example.com"])).toBe("other");
    expect(siteOf("example.com.attacker.test", ["example.com"])).toBe("other");
    expect(siteOf("example.com", [""])).toBe("other");
  });
});
