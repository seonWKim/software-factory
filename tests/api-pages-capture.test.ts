// pages.capture (design 04-chat-agent, RFC 0028 P11): one fresh PNG of one dashboard page on this computer, taken by
// scripts/responsive/capture.mjs through chromeBrowser on a host exec, at the merge run's widths and themes. The browser
// is a fake (vi.mock): no Chrome runs here.

import { realpathSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { HealthMonitor } from "../src/ui/health.js";
import { respond } from "../src/ui/server.js";
import type { ServerDeps } from "../src/ui/server.js";
import { newStore } from "./helpers/store.js";

const fake = vi.hoisted(() => ({
  opened: [] as { env: Record<string, string | undefined>; o: { dashboard?: string; only?: { path: string; width: number; theme: string } } }[],
  host: [] as { pwd: string; script: number | null; envKeys: string[] }[],
  unavailable: false,
}));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

vi.mock("../src/shared/chrome-browser.js", async (orig) => {
  const real = await orig<typeof import("../src/shared/chrome-browser.js")>();
  const { CaptureUnavailable } = await import("../src/shared/screenshots.js");
  return {
    ...real,
    chromeBrowser: (env: Record<string, string | undefined>, o: (typeof fake.opened)[number]["o"]) => ({
      async open(exec: import("../src/shared/screenshots.js").RunExec, signal: AbortSignal) {
        fake.opened.push({ env, o });
        // What the real browser does first: runs commands through the exec it is given, here proved to run on the host.
        const cut = real.captureEnv({ ...env, GITHUB_TOKEN: "ghp_secret" });
        const pwd = await exec(["pwd"], { env: cut, signal });
        const script = await exec(["test", "-f", "scripts/responsive/capture.mjs"], { env: cut, signal });
        const envKeys = (await exec(["env"], { env: cut, signal })).stdout.split("\n").filter(Boolean).map((l) => l.split("=")[0]!);
        fake.host.push({ pwd: pwd.stdout.trim(), script: script.exit_code, envKeys });
        if (fake.unavailable) throw new CaptureUnavailable("Chrome is not installed on this worker (set CHROME_PATH)");
        return { pages: [{ name: o.only!.path, path: o.only!.path }], shoot: async () => PNG, close: async () => {} };
      },
    }),
  };
});

async function get(query: string) {
  const clock = new FakeClock("2026-12-17T09:00:00.000Z");
  const { store } = await newStore(clock);
  const d = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock) } as unknown as ServerDeps;
  const r = await respond(d, { method: "GET", url: `/api/v1/pages/capture?${query}`, host: "127.0.0.1:4310" });
  return { status: r.status, value: JSON.parse(String(r.body)) as { png?: string; width?: number; theme?: string; error?: string } };
}

describe("pages.capture", () => {
  it("answers a PNG of a dashboard page at a merge-run width and theme", async () => {
    const r = await get("page=tasks&width=1280&theme=dark");
    expect(r.status).toBe(200);
    expect(r.value).toEqual({ png: PNG.toString("base64"), width: 1280, theme: "dark" });
    expect(Buffer.from(r.value.png!, "base64").subarray(0, 4)).toEqual(PNG.subarray(0, 4));
    // A tab of a sidebar page is a page too.
    expect((await get("page=tasks%3Ftab%3Dwork&width=390&theme=light")).status).toBe(200);
  });

  it("reads the owner's dashboard on localhost, one shot, through capture.mjs on the host, never a sandbox", async () => {
    fake.opened.length = 0;
    fake.host.length = 0;
    expect((await get("page=health&width=390&theme=light")).status).toBe(200);
    const [opened] = fake.opened;
    expect(opened!.o.only).toEqual({ path: "health", width: 390, theme: "light" });
    expect(new URL(opened!.o.dashboard!).hostname).toBe("127.0.0.1");
    const [host] = fake.host;
    // The exec runs in the factory checkout, where scripts/responsive/capture.mjs is, with no token in its env.
    expect(realpathSync(host!.pwd)).toBe(realpathSync(process.cwd()));
    expect(host!.script).toBe(0);
    expect(host!.envKeys).not.toContain("GITHUB_TOKEN");
  });

  it("refuses a URL, localhost included, and calls no browser", async () => {
    fake.opened.length = 0;
    for (const page of ["https://example.com/app/tasks", "http://localhost:4310/app/tasks", "http://127.0.0.1:4310/app/tasks", "//example.com/tasks"]) {
      const r = await get(`page=${encodeURIComponent(page)}&width=1280&theme=light`);
      expect(r.status, page).toBe(400);
      expect(r.value.error).toMatch(/never a URL/);
    }
    expect(fake.opened).toEqual([]);
  });

  it("refuses a page off the sidebar list, a width other than 390 or 1280, and a theme other than light or dark", async () => {
    fake.opened.length = 0;
    expect((await get("page=nowhere&width=1280&theme=light")).status).toBe(400);
    expect((await get("page=items%2Fwi_fixture&width=1280&theme=light")).status).toBe(400);
    expect((await get("page=tasks&width=800&theme=light")).status).toBe(400);
    expect((await get("page=tasks&width=1280&theme=sepia")).status).toBe(400);
    expect(fake.opened).toEqual([]);
  });

  it("answers 503 when the browser is not available", async () => {
    fake.unavailable = true;
    try {
      const r = await get("page=tasks&width=1280&theme=light");
      expect(r.status).toBe(503);
      expect(r.value.error).toMatch(/Chrome is not installed/);
    } finally {
      fake.unavailable = false;
    }
  });
});
