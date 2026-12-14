// Design 05-browser: the headless backend uses its own DevTools driver in src/impl/browser/ and imports no
// playwright-core.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { headlessBackend } from "../../src/impl/browser/headless.js";
import { FormSubmits } from "../../src/impl/browser/targets.js";

const DIR = join("src", "impl", "browser");

describe("the own DevTools driver", () => {
  it("lives in src/impl/browser/, is the backend's default launcher, and imports no playwright-core", () => {
    const headless = readFileSync(join(DIR, "headless.ts"), "utf8");
    expect(headless).toMatch(/from "\.\/devtools\.js"/);
    expect(headless).toMatch(/deps\.launch \?\? devtoolsLaunch/);
    const files = readdirSync(DIR).filter((f) => f.endsWith(".ts"));
    expect(files).toEqual(expect.arrayContaining(["devtools.ts", "targets.ts", "headless.ts"]));
    for (const file of files) expect(readFileSync(join(DIR, file), "utf8"), file).not.toMatch(/from\s+["']playwright|import\(\s*["']playwright|require\(\s*["']playwright/);
    // playwright-core is a dev dependency of the responsive check only; the factory itself ships without it.
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { dependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain("playwright-core");
  });

  it("builds a backend without a browser until a page opens", () => {
    expect(headlessBackend({ clock: new FakeClock() })).toHaveProperty("open");
  });

  it("resolves a name through the injected lookup, and answers nothing for one that does not resolve", async () => {
    const backend = headlessBackend({ clock: new FakeClock(), lookup: async (h) => (h === "a.test" ? ["93.184.216.34"] : Promise.reject(new Error("ENOTFOUND"))) });
    expect(await backend.resolve("a.test")).toEqual(["93.184.216.34"]);
    expect(await backend.resolve("nowhere.test")).toEqual([]);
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
