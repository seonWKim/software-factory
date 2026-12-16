// Design 05-browser: the headless backend opens each page in a fresh profile under the run folder and removes it when
// the page closes; screenshots go only into the run folder; every wait is timed by the Clock. A fake launch stands in
// for the own DevTools driver (devtools.ts), so no browser starts.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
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

const open = (url: string, run_dir: string) => ({ url, run_dir, allow: async () => true, policy: { allow: [], dashboard_port: null } });

describe("headless profiles and screenshots", () => {
  it("opens each page in a fresh profile under the run folder and removes it on close", async () => {
    const run_dir = tempDir("sf-headless-");
    const f = fakeLaunch();
    const backend = headlessBackend({ clock: new FakeClock(), launch: f.launch });
    const a = await backend.open(open("http://localhost:3000/", run_dir));
    const b = await backend.open(open("http://localhost:3000/", run_dir));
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
    const page = await headlessBackend({ clock: new FakeClock(), launch: fakeLaunch().launch }).open(open("http://localhost/", run_dir));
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
    const opening = headlessBackend({ clock, launch: f.launch }).open(open("http://localhost/slow", run_dir));
    const failed = expect(opening).rejects.toThrow(/loading http:\/\/localhost\/slow took longer than/);
    await new Promise((r) => setTimeout(r, 10));
    clock.advance(HEADLESS_STEP_MS);
    await failed;
    expect(f.closed()).toBe(1);
    expect(f.signals[0]?.aborted).toBe(true);
    expect(readdirSync(run_dir)).toEqual([]);
  });
});
