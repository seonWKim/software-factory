// Uniformity + responsive measurement for the Gongbang dashboard.
// Run with Playwright MCP: copy this file into the MCP's output folder (it only reads files there; see SKILL.md step 3),
// then browser_run_code_unsafe { filename: "<that folder>/ux-measure.js" }
// Edit BASE / PAGES / SIZES at the top for another instance (e.g. a project's dashboard on 4312).
// GET only: it navigates and reads computed styles; it never clicks.
async (page) => {
  const BASE = 'http://127.0.0.1:4310/app/';
  const PAGES = ['tasks', 'calendar', 'plugins', 'items', 'health', 'rules', 'runners', 'data', 'settings'];
  const SIZES = [[1440, 900], [1024, 768], [768, 1024], [390, 844]];
  const THEMES = ['light', 'dark'];
  const out = { pages: {}, responsive: [], api: [] };

  page.on('requestfinished', (r) => {
    if (r.url().includes('/api/')) out.api.push([r.url().replace(/^https?:\/\/[^/]+/, ''), Math.round(r.timing().responseEnd)]);
  });

  const measure = () => {
    const main = document.querySelector('main') || document.body;
    const cs = (e) => getComputedStyle(e);
    const box = (e) => e.getBoundingClientRect();
    const tally = (els, f) => { const m = {}; els.forEach((e) => { const k = f(e); if (k != null) m[k] = (m[k] || 0) + 1; }); return m; };
    const all = [...main.querySelectorAll('*')];
    const visible = (e) => e.offsetParent !== null;
    const buttons = [...main.querySelectorAll('button')].filter(visible);
    const text = main.innerText;
    return {
      h1: [...main.querySelectorAll('h1')].map((e) => `${e.innerText.slice(0, 30)} ${cs(e).fontSize}/${cs(e).fontWeight}`),
      h2Sizes: tally([...main.querySelectorAll('h2')], (e) => cs(e).fontSize),
      contentWidth: Math.round(Math.max(...[...main.children].map((c) => box(c).width))),
      buttonHeights: tally(buttons, (b) => Math.round(box(b).height)),
      smallTargets: buttons.filter((b) => box(b).height < 24 || box(b).width < 24).map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim().slice(0, 20)),
      cardRadius: tally(all.filter((e) => cs(e).borderTopWidth === '1px' && box(e).width > 300), (e) => cs(e).borderRadius),
      pills: [...new Set(all.filter((e) => cs(e).borderRadius === '9999px' && e.innerText && box(e).height < 30).map((e) => `${cs(e).backgroundColor}|${cs(e).color}|${e.innerText.trim().slice(0, 14)}`))].slice(0, 12),
      linkColors: tally([...main.querySelectorAll('a')].filter(visible), (a) => cs(a).color),
      fontSizes: tally(all.filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())), (e) => cs(e).fontSize),
      rawIds: (text.match(/\b(wi|run|tk)_[0-9a-f]{6,}/g) || []).length,
      snakeCase: [...new Set(text.match(/\b[a-z]+_[a-z_]+\b/g) || [])].slice(0, 15),
      loadingPlaceholders: main.querySelectorAll('[aria-busy=true], .animate-pulse').length,
      unlabeledFields: [...main.querySelectorAll('input,textarea,select')].filter((f) => !(f.labels && f.labels.length) && !f.getAttribute('aria-label')).length,
      duplicateFieldNames: Object.entries(tally([...document.querySelectorAll('textarea,input')], (f) => f.getAttribute('aria-label') || f.placeholder || null)).filter(([, n]) => n > 1).map(([k, n]) => `${k} x${n}`),
    };
  };

  const responsive = () => {
    const doc = document.documentElement;
    const overflowX = doc.scrollWidth > doc.clientWidth + 1;
    const offenders = [...document.querySelectorAll('main *')]
      .filter((e) => e.getBoundingClientRect().right > doc.clientWidth + 1 && e.offsetParent !== null)
      .slice(0, 5).map((e) => `${e.tagName}.${String(e.className).slice(0, 30)}`);
    const clipped = [...document.querySelectorAll('main button, main a')]
      .filter((e) => e.offsetParent !== null && e.scrollWidth > e.clientWidth + 1).length;
    const tinyText = [...document.querySelectorAll('main *')]
      .filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 11).length;
    const aside = document.querySelector('aside, nav');
    return { overflowX, offenders, clipped, tinyText, sidebarWidth: aside ? Math.round(aside.getBoundingClientRect().width) : null };
  };

  for (const p of PAGES) {
    const errors = [];
    const onConsole = (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 120)); };
    page.on('console', onConsole);
    await page.setViewportSize({ width: 1440, height: 900 });
    const t0 = Date.now();
    await page.goto(BASE + p);
    await page.waitForTimeout(2500);
    out.pages[p] = { url: page.url(), ms: Date.now() - t0, ...(await page.evaluate(measure)), consoleErrors: errors };
    for (const [w, h] of SIZES) {
      for (const theme of THEMES) {
        await page.setViewportSize({ width: w, height: h });
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate((t) => document.documentElement.classList.toggle('dark', t === 'dark'), theme);
        await page.waitForTimeout(400);
        const r = await page.evaluate(responsive);
        if (r.overflowX || r.clipped || r.tinyText) out.responsive.push({ page: p, size: `${w}x${h}`, theme, ...r });
      }
    }
    page.off('console', onConsole);
  }
  out.api.sort((a, b) => b[1] - a[1]);
  out.api = out.api.slice(0, 10);
  return out;
}
