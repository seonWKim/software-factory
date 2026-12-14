// The WebKit pass of `npm run check:responsive`: the owner reads the dashboard in WebKit (Safari, the cmux browser),
// and WebKit lays some things out differently from Chrome (a fit-content <dialog> from a zero flex basis drew as a
// 2px line there only, 072d1d8b). The same pages and rules, in headless WebKit through playwright-core, at the widest
// and the narrowest window, light and dark.
//
// Needs the playwright-core devDependency and its WebKit build (`npm run setup:webkit`, once). Without them the pass
// is skipped with a line saying so; in CI (`CI` set) a missing WebKit fails the check instead.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { limit } from "./cdp.mjs";
import { LIMITS, checkLayout } from "./rules.mjs";
import { survive } from "./survive.mjs";

/** How long one script may run in a page; Playwright limits its own steps but not an evaluate. */
const SCRIPT_MS = 60_000;

export const WEBKIT_VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
];

/** playwright-core's webkit launcher, or the reason it is not there. */
async function webkitBrowser() {
  let webkit;
  try {
    ({ webkit } = await import("playwright-core"));
  } catch {
    return { missing: "playwright-core is not installed (npm install)" };
  }
  try {
    return { browser: await webkit.launch() };
  } catch (e) {
    return { missing: `WebKit did not start (npm run setup:webkit): ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}` };
  }
}

/** Playwright's words for a page, context or browser that is gone. */
const died = (e) => /has been closed|(Target|Page) crashed|Browser closed/.test(e.message);

/**
 * Runs `checkLayout` on every page at WEBKIT_VIEWPORTS in light and dark. `prepare` is the page's PREPARE script (or
 * undefined), `openDetails` opens every <details>. Returns { failures, warnings, checks, skipped }. A WebKit that dies on
 * the way is started again (survive.mjs); one that cannot start at all skips the pass.
 */
export async function webkitPass({ url, pages, prepare, openDetails, shots, start = webkitBrowser }) {
  const open = async ({ browser }) => ({ page: await browser.newPage(), close: () => browser.close() });
  const first = await start();
  if (first.missing) {
    if (process.env.CI) return { failures: [`webkit  ${first.missing}`], warnings: [], checks: 0 };
    return { failures: [], warnings: [], checks: 0, skipped: first.missing };
  }
  await mkdir(shots, { recursive: true });
  const states = pages.flatMap((p) => ["light", "dark"].flatMap((theme) => WEBKIT_VIEWPORTS.map((vp) => ({ where: `${p.name} ${vp.width}x${vp.height} ${theme} webkit`, p, theme, vp }))));
  const look = async ({ page }, { where, p, theme, vp }) => {
    const run = (script) => limit(page.evaluate(script), SCRIPT_MS, `${where}: a page script`);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.setViewportSize(vp);
    await page.goto(`${url}/app/${p.path}`);
    await page.waitForLoadState("networkidle").catch(() => {});
    if (prepare(p.name)) await run(prepare(p.name));
    await run(openDetails);
    await page.waitForTimeout(150);
    const { failures: found } = await run(`(${checkLayout.toString()})(${JSON.stringify(LIMITS)})`);
    if (found.length === 0) return { failures: [], warnings: [] };
    const shot = join(shots, `${p.name}-${vp.width}x${vp.height}-${theme}-webkit.png`);
    await writeFile(shot, await page.screenshot());
    const line = (f) => `${where}  ${f.rule}  ${f.selector}  (${f.detail})  ${shot}`;
    return { failures: found.filter((f) => !f.warn).map(line), warnings: found.filter((f) => f.warn).map(line) };
  };
  const again = async () => {
    const next = await start();
    if (next.missing) throw new Error(`WebKit died and could not be started again: ${next.missing}`);
    return open(next);
  };
  return survive({ name: "WebKit", first: await open(first), start: again, died, states, look });
}
