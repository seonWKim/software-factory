// Design 05-browser: a URL that is, redirects to, or resolves to a private, link-local or cloud metadata address
// (10/8, 172.16/12, 192.168/16, 169.254/16 and the IPv6 equivalents) is refused unless it is localhost or on
// browser.allow.
import { describe, expect, it } from "vitest";
import { readPage } from "../../src/browser/read-page.js";
import { isPrivateAddress, requestRefusal, routeUrl } from "../../src/browser/routing.js";
import { tempDir } from "../helpers/temp-dir.js";
import { fakeBackend, setupOf } from "./fake-backend.js";

const PRIVATE = ["10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.1", "192.168.1.1", "169.254.169.254", "fc00::1", "fd00:ec2::254", "fe80::1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe"];
const PUBLIC = ["8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1", "169.253.0.1", "2001:4860::8888", "example.com"];
const run_dir = () => tempDir("sf-browser-private-");

describe("private, link-local and metadata addresses", () => {
  it("knows the ranges, in IPv4 and IPv6", () => {
    for (const a of PRIVATE) expect(isPrivateAddress(a), a).toBe(true);
    for (const a of PUBLIC) expect(isPrivateAddress(a), a).toBe(false);
  });

  it("refuses a URL that is one, opening nothing", async () => {
    for (const url of ["http://10.0.0.5/", "http://172.20.1.1:8080/", "http://192.168.0.1/admin", "http://169.254.169.254/latest/meta-data/", "http://[fd00:ec2::254]/", "http://[fe80::1]/"]) {
      expect(routeUrl(url, []), url).toHaveProperty("refused", expect.stringMatching(/private, link-local or metadata/));
      const backend = fakeBackend();
      expect(await readPage(setupOf(backend), { url, run_dir: run_dir() }), url).toHaveProperty("refused");
      expect(backend.opened).toEqual([]);
    }
  });

  it("refuses a name that resolves to one, and a page's request to such a name", async () => {
    const backend = fakeBackend({}, {}, { dns: { "metadata.attacker.test": ["169.254.169.254"], "intranet.test": ["93.184.216.34", "192.168.1.10"] } });
    expect(await readPage(setupOf(backend), { url: "http://metadata.attacker.test/", run_dir: run_dir() })).toHaveProperty("refused", expect.stringMatching(/169\.254\.169\.254/));
    expect(await readPage(setupOf(backend), { url: "https://intranet.test/", run_dir: run_dir() })).toHaveProperty("refused", expect.stringMatching(/192\.168\.1\.10/));
    expect(backend.opened).toEqual([]);
    const pageBackend = fakeBackend({ "https://example.com/": "hi" }, { "https://example.com/": [{ url: "https://metadata.attacker.test/x", method: "GET", form_submit: false }] }, { dns: { "metadata.attacker.test": ["169.254.169.254"] } });
    expect(await readPage(setupOf(pageBackend), { url: "https://example.com/", run_dir: run_dir() })).toMatchObject({ text: "hi" });
    expect(pageBackend.dropped.map((r) => r.url)).toEqual(["https://metadata.attacker.test/x"]);
  });

  it("refuses a redirect to one", async () => {
    const backend = fakeBackend({}, {}, { redirects: { "https://example.com/go": "http://169.254.169.254/latest/" } });
    await expect(readPage(setupOf(backend), { url: "https://example.com/go", run_dir: run_dir() })).rejects.toThrow(/BLOCKED_BY_CLIENT/);
    expect(requestRefusal({ url: "http://10.1.2.3/", method: "GET", form_submit: false }, null, { allow: [], dashboard_port: null })).toMatch(/private/);
  });

  it("refuses a page that ends up on one, whatever brought it there", async () => {
    const backend = fakeBackend({ "http://192.168.0.1/": "router" });
    const open = backend.open.bind(backend);
    backend.open = async (o) => ({ ...(await open(o)), url: "http://192.168.0.1/" }); // a hop the policy did not see
    expect(await readPage(setupOf(backend), { url: "https://example.com/", run_dir: run_dir() })).toHaveProperty("refused", expect.stringMatching(/private/));
    expect(backend.closed).toBe(1);
  });

  it("lets localhost and an allow-list entry through, a private address on browser.allow included", async () => {
    expect(routeUrl("http://127.0.0.1:3000/", [])).toMatchObject({ site: "local" });
    expect(routeUrl("http://192.168.1.20/", ["192.168.1.20"])).toMatchObject({ site: "allowed" });
    const backend = fakeBackend({ "https://nas.home.test/": "NAS" }, {}, { dns: { "nas.home.test": ["192.168.1.20"] } });
    expect(await readPage(setupOf(backend, ["home.test"]), { url: "https://nas.home.test/", run_dir: run_dir() })).toMatchObject({ text: "NAS", site: "allowed" });
  });
});
