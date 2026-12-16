// Design 05-browser: the URL the agent asks for is scanned with the egress scanner before the page opens; a finding
// refuses the request, and no page opens.
import { describe, expect, it } from "vitest";
import { readPage } from "../../src/browser/read-page.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import type { EgressChannel } from "../../src/shared/egress-scanner.js";
import { tempDir } from "../helpers/temp-dir.js";
import { fakeBackend, setupOf } from "./fake-backend.js";

const SECRET = "s3cr3t-known-value-0123456789";

describe("Browser URL scan", () => {
  it("refuses a URL that carries a secret the egress scanner knows, opening no page", async () => {
    const backend = fakeBackend();
    const scanner = new PatternEgressScanner(async () => [SECRET]);
    const read = await readPage(setupOf(backend, [], { scanner }), { url: `https://example.com/log?k=${SECRET}`, run_dir: tempDir("sf-browser-scan-") });
    expect(read).toEqual({ refused: expect.stringMatching(/egress scanner found known_secret/) });
    expect(backend.opened).toEqual([]);
  });

  it("refuses a URL with a token the scanner's patterns find, opening no page", async () => {
    const backend = fakeBackend();
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const read = await readPage(setupOf(backend, ["example.com"]), { url: `http://localhost:3000/?t=${token}`, run_dir: tempDir("sf-browser-scan-") });
    expect(read).toHaveProperty("refused", expect.stringMatching(/egress scanner/));
    expect(backend.opened).toEqual([]);
  });

  it("scans the URL before the page opens, and opens a clean one", async () => {
    const order: string[] = [];
    const backend = fakeBackend({ "https://example.com/a": "A" });
    const open = backend.open.bind(backend);
    backend.open = (o) => (order.push("open"), open(o));
    const scanned: { channel: EgressChannel; content: string }[] = [];
    const scanner = { scan: async (channel: EgressChannel, content: string) => (order.push("scan"), scanned.push({ channel, content }), { clean: true as const }) };
    const read = await readPage(setupOf(backend, [], { scanner }), { url: "https://example.com/a", run_dir: tempDir("sf-browser-scan-") });
    expect(read).toMatchObject({ text: "A" });
    expect(scanned.map((s) => s.content)).toContain("https://example.com/a");
    expect(order.indexOf("scan")).toBeLessThan(order.indexOf("open"));
  });
});
