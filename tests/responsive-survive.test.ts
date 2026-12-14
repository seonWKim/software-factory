// A browser that dies in the middle of `npm run check:responsive` (scripts/responsive/webkit.mjs and chrome.mjs, design
// 09-dashboard-api): it is started again, and only the page and size it died on is repeated, once. Stand-in browsers.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const at = (name: string) => pathToFileURL(join(fileURLToPath(new URL("..", import.meta.url)), "scripts", "responsive", name)).href;
interface Result { failures: string[]; warnings: string[]; checks: number; skipped?: string }
type Pass = (o: object) => Promise<Result>;
const { webkitPass, WEBKIT_VIEWPORTS } = (await import(at("webkit.mjs"))) as { webkitPass: Pass; WEBKIT_VIEWPORTS: object[] };
const { chromePass, VIEWPORTS } = (await import(at("chrome.mjs"))) as { chromePass: Pass; VIEWPORTS: object[] };
const { Gone } = (await import(at("cdp.mjs"))) as { Gone: new (message: string) => Error };

/** What every stand-in shares: each state measured ("page widthxheight theme"), the browsers started and closed, and how often a state kills its browser. */
let measured: string[];
let started: number;
let closed: number;
let kills: Record<string, number>;
let shots: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  [measured, started, closed, kills] = [[], 0, 0, {}];
  shots = mkdtempSync(join(tmpdir(), "sf-survive-"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(shots, { recursive: true, force: true });
});

/** A tab: where it is, and what looking at it there gives; `gone` is the error the engine's driver throws once its browser died. */
function tab(gone: () => Error) {
  const on = { page: "", size: "", theme: "", dead: false };
  const check = () => {
    if (on.dead) throw gone();
  };
  return {
    on,
    check,
    script(text: string) {
      check();
      if (!text.includes("limits")) return text.includes("classList") ? on.theme === "dark" : undefined;
      const state = `${on.page} ${on.size} ${on.theme}`;
      if ((kills[state] ?? 0) > 0) {
        kills[state]!--;
        on.dead = true;
        check();
      }
      measured.push(state);
      return { failures: [], sizes: {} };
    },
  };
}

const webkit = async () => {
  started++;
  const t = tab(() => new Error("page.evaluate: Target page, context or browser has been closed"));
  const page = {
    emulateMedia: async ({ colorScheme }: { colorScheme: string }) => (t.check(), void (t.on.theme = colorScheme)),
    setViewportSize: async (v: { width: number; height: number }) => (t.check(), void (t.on.size = `${v.width}x${v.height}`)),
    goto: async (url: string) => (t.check(), void (t.on.page = url.split("/app/")[1]!)),
    waitForLoadState: async () => t.check(),
    waitForTimeout: async () => t.check(),
    evaluate: async (text: string) => t.script(text),
  };
  return { browser: { newPage: async () => page, close: async () => void closed++ } };
};

const chrome = async () => {
  started++;
  const t = tab(() => new Gone("Chrome closed the connection"));
  const page = {
    where: "",
    async send(method: string, p: { features?: { value: string }[]; width?: number; height?: number }) {
      t.check();
      if (method === "Emulation.setEmulatedMedia") t.on.theme = p.features![0]!.value;
      if (method === "Emulation.setDeviceMetricsOverride") t.on.size = `${p.width}x${p.height}`;
    },
    goto: async (url: string) => (t.check(), void (t.on.page = url.split("/app/")[1]!)),
    frames: async () => t.check(),
    idle: async () => t.check(),
    eval: async (text: string) => t.script(text),
    takeConsole: () => [],
  };
  return { page, close: async () => void closed++ };
};

describe.each([["WebKit", webkitPass, webkit, WEBKIT_VIEWPORTS.length], ["Chrome", chromePass, chrome, VIEWPORTS.length]] as const)("%s dies in the middle of the check", (name, pass, start, sizes) => {
  const run = (o: object = {}) => pass({ url: "http://x", pages: ["tasks", "chat", "calendar"].map((p) => ({ name: p, path: p })), prepare: () => undefined, openDetails: "1", shots, start, ...o });
  const all = 3 * sizes * 2;

  it("once: it is started again, only that page and size is repeated, and the check passes with a warning naming it", async () => {
    kills = { "chat 390x844 dark": 1 };
    const r = await run();
    expect(r.failures).toEqual([]);
    expect(r.checks).toBe(all);
    expect(measured).toHaveLength(all);
    expect(new Set(measured).size).toBe(all);
    expect(warn.mock.calls.flat().join()).toMatch(new RegExp(`chat 390x844 dark.*${name}`));
    expect([started, closed]).toEqual([2, 2]);
  });

  it("twice on the same page and size: that is a failure naming it, and the rest is still checked", async () => {
    kills = { "chat 390x844 dark": 2 };
    const r = await run();
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0]).toMatch(/^chat 390x844 dark.*browser-died/);
    expect(measured).toHaveLength(all - 1);
    expect(closed).toBe(started);
  });

  it("any other error is not taken for a dead browser, and the browser is closed", async () => {
    await expect(run({ prepare: () => { throw new Error("a bug in the check"); } })).rejects.toThrow("a bug in the check");
    expect([started, closed]).toEqual([1, 1]);
  });
});
