// The Chrome pass of `npm run check:responsive`: every page at every size, light and dark, in headless Chrome (cdp.mjs).
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Gone, STILL } from "./cdp.mjs";
import { LIMITS, checkLayout } from "./rules.mjs";
import { survive } from "./survive.mjs";

export const VIEWPORTS = [
  { width: 1280, height: 800 },
  // The item page's wireframe size: item-primary-top checks the primary Button's top here (design 09-dashboard-item).
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  // Below the sidebar's 1024px breakpoint, with the icon-only sidebar: row titles must not wrap (title-wrap).
  { width: 800, height: 1024 },
  { width: 768, height: 1024 },
  { width: 390, height: 844 },
  // Short: sticky headers and panels must not cover the content or make it unreachable.
  { width: 390, height: 560 },
];
export const THEMES = ["light", "dark"];

/**
 * Runs `checkLayout` on every page at VIEWPORTS in light and dark, and compares the h1 and h2 sizes across pages. A page
 * is loaded once for each theme, then resized. `start()` opens Chrome ({ page, close }); one that dies on the way is
 * started again (survive.mjs). `prepare` is the page's PREPARE script (or undefined), `openDetails` opens every
 * <details>. Returns { failures, warnings, checks }.
 */
export async function chromePass({ url, pages, prepare, openDetails, shots, start }) {
  /** The first page's h1 and h2 font sizes per viewport and theme: every other page must match them. */
  const headingSizes = new Map();
  const states = pages.flatMap((p) => THEMES.flatMap((theme) => VIEWPORTS.map((vp) => ({ where: `${p.name} ${vp.width}x${vp.height} ${theme}`, p, theme, vp }))));

  const load = async (page, { p, theme }) => {
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }, STILL] });
    await page.send("Emulation.setDeviceMetricsOverride", { ...VIEWPORTS[0], deviceScaleFactor: 1, mobile: false });
    await page.goto(`${url}/app/${p.path}`);
    // The app keeps a chosen theme in localStorage (sf-theme); the profile is fresh, so it follows the media.
    if (prepare(p.name)) {
      await page.eval(prepare(p.name));
      await page.idle();
    }
    await page.eval(openDetails);
    const dark = await page.eval(`document.documentElement.classList.contains("dark")`);
    if (dark !== (theme === "dark")) throw new Error(`${p.name}: the page did not follow prefers-color-scheme: ${theme}`);
  };

  const look = async (open, state) => {
    const { page } = open;
    const { where, p, theme, vp } = state;
    page.where = where;
    if (open.p !== p || open.theme !== theme) {
      await load(page, state);
      Object.assign(open, { p, theme });
    }
    await page.send("Emulation.setDeviceMetricsOverride", { ...vp, deviceScaleFactor: 1, mobile: false });
    await page.frames();
    // An open menu or popover measures its side when it opens: close and open it again at this size.
    if (p.name.startsWith("menu-") || p.name.startsWith("popover-")) {
      await page.eval(`document.querySelector('[aria-haspopup="menu"][aria-expanded="true"], [aria-haspopup="dialog"][aria-expanded="true"]')?.click()`);
      await page.eval(prepare(p.name));
      await page.frames();
    }
    await page.eval(`document.querySelectorAll("[data-responsive-fail]").forEach((e) => e.removeAttribute("data-responsive-fail"))`);
    const { failures: found, sizes } = await page.eval(`(${checkLayout.toString()})(${JSON.stringify(LIMITS)})`);
    const [failures, warnings] = [[], []];
    for (const [tag, size] of Object.entries(sizes)) {
      if (size === null) continue;
      const key = `${tag} ${vp.width}x${vp.height} ${theme}`;
      const first = headingSizes.get(key);
      if (!first) headingSizes.set(key, { size, page: p.name });
      else if (first.size !== size) failures.push(`${where}  heading-size  ${tag}  (${size}, the ${first.page} page's ${tag} is ${first.size})`);
    }
    // What the page logged since its load (at the first viewport) or the previous viewport.
    for (const message of page.takeConsole()) failures.push(`${where}  console  ${message}`);
    if (found.length === 0) return { failures, warnings };
    const shot = join(shots, `${p.name}-${vp.width}x${vp.height}-${theme}.png`);
    // Failing elements outlined in red, the first one scrolled into view. Set through the CSSOM: the page's CSP
    // (style-src 'self') blocks an injected <style>, and the blocked style showed up as a console failure.
    const OUTLINE = `document.querySelectorAll("[data-responsive-fail]").forEach((e) => { e.style.setProperty("outline", "2px solid red", "important"); e.style.setProperty("outline-offset", "-1px"); })`;
    await page.eval(`${OUTLINE}; document.querySelector("body [data-responsive-fail]")?.scrollIntoView({ block: "center" })`);
    const { data } = await page.send("Page.captureScreenshot", { format: "png" });
    await page.eval(`document.querySelectorAll("[data-responsive-fail]").forEach((e) => { e.style.removeProperty("outline"); e.style.removeProperty("outline-offset"); }); scrollTo(0, 0)`);
    await writeFile(shot, Buffer.from(data, "base64"));
    for (const f of found) (f.warn ? warnings : failures).push(`${where}  ${f.rule}  ${f.selector}  (${f.detail})  ${shot}`);
    return { failures, warnings };
  };
  return survive({ name: "Chrome", first: await start(), start, died: (e) => e instanceof Gone, states, look });
}
