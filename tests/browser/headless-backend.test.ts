// Design 05-browser: the headless backend opens each page in a fresh profile under the run folder and removes it when
// the page closes; screenshots go only into the run folder; every wait is timed by the Clock. A fake launch stands in
// for the own DevTools driver (devtools.ts), so no browser starts. The driver itself imports no playwright-core.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { FormSubmits } from "../../src/impl/browser/devtools.js";
import { HEADLESS_STEP_MS, type HeadlessDriver, type HeadlessLaunch, PROFILE_PREFIX, headlessBackend } from "../../src/impl/browser/headless.js";
import { tempDir } from "../helpers/temp-dir.js";

function fakeLaunch(goto: HeadlessDriver["goto"] = async (url) => ({ url, status: 200 })) {
  const profiles: string[] = [];
  const signals: AbortSignal[] = [];
  let closed = 0;
  const launch: HeadlessLaunch = async ({ profile_dir, signal }) => {
    profiles.push(profile_dir);
    signals.push(signal);
    return { goto, text: async () => "page text", screenshot: async (p) => writeFileSync(p, "PNG"), close: async () => void closed++ };
  };
  return { launch, profiles, signals, closed: () => closed };
}

const allow = () => true;

describe("headless browser backend", () => {
  it("opens each page in a fresh profile under the run folder and removes it on close", async () => {
    const run_dir = tempDir("sf-headless-");
    const f = fakeLaunch();
    const backend = headlessBackend({ clock: new FakeClock(), launch: f.launch });
    const a = await backend.open({ url: "http://localhost:3000/", run_dir, allow });
    const b = await backend.open({ url: "http://localhost:3000/", run_dir, allow });
    expect(f.profiles[0]).not.toBe(f.profiles[1]);
    for (const p of f.profiles) {
      expect(dirname(p)).toBe(run_dir);
      expect(p.startsWith(join(run_dir, PROFILE_PREFIX))).toBe(true);
      expect(existsSync(p)).toBe(true);
    }
    await a.close();
    await a.close();
    await b.close();
    expect(f.closed()).toBe(2);
    expect(f.profiles.some((p) => existsSync(p))).toBe(false);
    expect(readdirSync(run_dir)).toEqual([]);
  });

  it("saves a screenshot inside the run folder and refuses a path outside it", async () => {
    const run_dir = tempDir("sf-headless-");
    const outside = tempDir("sf-headless-outside-");
    const page = await headlessBackend({ clock: new FakeClock(), launch: fakeLaunch().launch }).open({ url: "http://localhost/", run_dir, allow });
    await page.screenshot(join(run_dir, "shots", "..", "home.png"));
    expect(existsSync(join(run_dir, "home.png"))).toBe(true);
    await expect(page.screenshot(join(outside, "leak.png"))).rejects.toThrow(/only inside the run folder/);
    await expect(page.screenshot(join(run_dir, "..", "leak.png"))).rejects.toThrow(/only inside the run folder/);
    expect(readdirSync(outside)).toEqual([]);
    await page.close();
  });

  it("gives up on a page that does not load within the Clock's time limit, and removes its profile", async () => {
    const run_dir = tempDir("sf-headless-");
    const clock = new FakeClock();
    const f = fakeLaunch(() => new Promise(() => undefined));
    const opening = headlessBackend({ clock, launch: f.launch }).open({ url: "http://localhost/slow", run_dir, allow });
    const failed = expect(opening).rejects.toThrow(/loading http:\/\/localhost\/slow took longer than/);
    await new Promise((r) => setTimeout(r, 10));
    clock.advance(HEADLESS_STEP_MS);
    await failed;
    expect(f.closed()).toBe(1);
    expect(f.signals[0]?.aborted).toBe(true);
    expect(readdirSync(run_dir)).toEqual([]);
  });
});

describe("the own DevTools driver", () => {
  const BROWSER_SRC = ["devtools.ts", "headless.ts", "headless.plugin.ts"].map((f) => join("src", "impl", "browser", f));

  it("lives in src/impl/browser/ and imports no playwright-core", () => {
    const headless = readFileSync(BROWSER_SRC[1]!, "utf8");
    expect(headless).toMatch(/from "\.\/devtools\.js"/);
    expect(headless).toMatch(/deps\.launch \?\? devtoolsLaunch/);
    for (const file of BROWSER_SRC) expect(readFileSync(file, "utf8"), file).not.toMatch(/from\s+["']playwright|import\(\s*["']playwright/);
  });

  it("marks a navigation that a form submit asked for, GET or POST, once", () => {
    const forms = new FormSubmits();
    forms.requested("formSubmissionGet", "https://example.com/search?q=x#top");
    forms.requested("formSubmissionPost", "https://example.com/save");
    forms.requested("scriptInitiated", "https://example.com/next");
    expect(forms.take("https://example.com/search?q=x")).toBe(true);
    expect(forms.take("https://example.com/search?q=x")).toBe(false);
    expect(forms.take("https://example.com/save")).toBe(true);
    expect(forms.take("https://example.com/next")).toBe(false);
  });
});
