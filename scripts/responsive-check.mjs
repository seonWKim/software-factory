// `npm run check:responsive`: the dashboard must not break when the window's width or height changes. A local
// development check (not a factory feature), run in CI on every PR and push to main and by .claude/agents/ui-reviewer.md.
//
// It seeds a throwaway store (scripts/responsive/fixture.mjs), serves it with the built UI server on a free port,
// opens every dashboard page in the system's headless Chrome over CDP (scripts/responsive/cdp.mjs) at each
// VIEWPORT in light and dark, and applies the rules in scripts/responsive/rules.mjs: the layout rules and the page
// template's structure rules, whose h1 and h2 sizes are also compared across pages (`heading-size`, against the first
// page with that heading at the same viewport and theme). One line per failure; a
// screenshot of each failing page/viewport/theme, failing elements outlined, under .playwright-mcp/responsive/.
// A console error or a failed request (scripts/responsive/console.mjs) at a page/viewport/theme fails it too.
// Then the same pages and rules in headless WebKit at 1280 and 390 wide, light and dark (scripts/responsive/webkit.mjs),
// the engine the owner reads the dashboard in; skipped with a note when WebKit is not installed (npm run setup:webkit).
// Last, on macOS, the "popover-" pages in the Mac's own WebKit (scripts/responsive/system-webkit.mjs), which drew the
// calendar popover's body 24px tall where the playwright WebKit build did not.
//
// Usage: npm run check:responsive [-- --page settings]   (needs `npm run build` first; the npm script builds)
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findChrome, launch } from "./responsive/cdp.mjs";
import { THEMES, VIEWPORTS, chromePass } from "./responsive/chrome.mjs";
import { startFixture } from "./responsive/fixture.mjs";
import { LIMITS } from "./responsive/rules.mjs";
import { SYSTEM_WEBKIT_VIEWPORTS, systemWebkitPass } from "./responsive/system-webkit.mjs";
import { WEBKIT_VIEWPORTS, webkitPass } from "./responsive/webkit.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SHOTS = join(ROOT, ".playwright-mcp", "responsive");

/** The sidebar's pages, read from web/src/pages.ts so a new page is checked without editing this script. */
async function sidebarPages() {
  const src = await readFile(join(ROOT, "web", "src", "pages.ts"), "utf8");
  return [...src.matchAll(/\{\s*path:\s*"([^"]*)",\s*label:\s*"([^"]+)"/g)].map((m) => ({ name: m[1] || "floor", path: m[1] }));
}

/**
 * Opens a Calendar popover: Month first when `month`, then presses the first painted element matching `target` (an
 * event chip, or a month cell's "+N more") and waits for its dialog, so overlay-bounds and panel-collapsed check it.
 */
const openCalendar = (month, target) => `(async () => {
  // Up to 3 seconds by the clock (a hidden WebKit view slows its timers to one a second).
  const wait = async (find) => { for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const el = find(); if (el) return el; } return null; };
  if (${month}) [...document.querySelectorAll("[role=radio]")].find((b) => b.textContent.trim() === "Month" && b.getAttribute("aria-checked") !== "true")?.click();
  const el = await wait(() => [...document.querySelectorAll(${JSON.stringify(target)})].find((b) => b.getClientRects().length > 0 && (!${month} || b.closest("[role=table], [data-selected-day]"))));
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  el.click();
  await wait(() => document.querySelector("dialog[open]"));
  // A timer, not requestAnimationFrame: an offscreen WebKit view (system-webkit.swift) draws no frames.
  await new Promise((r) => setTimeout(r, 150));
})()`;

// Clicks that show more of a page without writing anything: Data's work_items table, then every <details>.
// The two "menu-" entries open a ⋯ menu (the top bar's More, the first Schedules row's), so overlay-bounds and small-target
// check the open menu at every viewport. The "popover-" entries open the Calendar's event popover in Week and Month
// and a month day's "+N more" list (owner #92: the popover's body drew 24px tall in WebKit). "dialog-new-event" opens the
// Calendar's New event dialog, so its fields are checked at every viewport (1280 and 390 among them).
const PREPARE = {
  data: `[...document.querySelectorAll('nav[aria-label="Tables"] button')].find((b) => b.textContent.startsWith("work_items"))?.click()`,
  "menu-top": `document.querySelector('header [aria-haspopup="menu"]')?.click()`,
  "menu-row": `document.querySelector('main [aria-haspopup="menu"]')?.click()`,
  "popover-week": openCalendar(false, '[data-capture-open="calendar-event"]'),
  "popover-month": openCalendar(true, '[data-capture-open="calendar-event"]'),
  "popover-more": openCalendar(true, "[data-more]"),
  // Needs you's cause row, opened to list its items (closed on the tasks page).
  "tasks-cause": `(async () => {
    const wait = async (find) => { for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const el = find(); if (el) return el; } return null; };
    (await wait(() => document.querySelector("[data-cause] [aria-expanded=false]")))?.click();
    if (!(await wait(() => document.querySelector("[data-cause] li")))) throw new Error("no cause row opened");
  })()`,
  "dialog-new-event": `(async () => {
    const wait = async (find) => { for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const el = find(); if (el) return el; } return null; };
    (await wait(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "New event")))?.click();
    await wait(() => document.querySelector("dialog[open]"));
    await new Promise((r) => setTimeout(r, 150));
  })()`,
};

/**
 * Opens the Evals page of `skill` in place, as the dashboard's own links do: the server answers 404 to a full load of
 * /app/evals/<skill>, since a skill ref is a folder path and an /app path segment may not decode to hold "/". So the
 * entry loads `data` (the page the sidebar marks for an evals page) and moves to evals/<skill> with pushState and a
 * popstate. It waits for the SKILL.md diff (the versions and the diff loaded, so the Compare Card is drawn too).
 */
const openEvals = (skill) => `(async () => {
  const wait = async (find) => { for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const el = find(); if (el) return el; } return null; };
  history.pushState(null, "", ${JSON.stringify(`/app/evals/${encodeURIComponent(skill)}`)});
  dispatchEvent(new PopStateEvent("popstate"));
  await wait(() => document.querySelector("[data-skill-diff]"));
  await new Promise((r) => setTimeout(r, 150));
})()`;
/**
 * The Chat page with a conversation: one answer, then a send that fails with one long unbroken token in its error (a
 * request id), as a model error reads. The chat's send route is answered in the page (no model in the fixture), so the
 * error row and Try again are checked at every viewport (owner 2026-11-27: at 767px the column ran past the right edge).
 */
const CHAT_ERROR = `(async () => {
  const wait = async (find) => { for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const el = find(); if (el) return el; } return null; };
  const real = window.fetch;
  let n = 0;
  const answer = (body, status) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  window.fetch = (url, init) => !String(url).includes("/api/v1/chat/send") ? real(url, init) : Promise.resolve(++n === 1
    ? answer({ turn_id: "ct_1", session_id: "cs_1", outcome: "answered", reply: "Two tasks need you: the calendar sync review and the failed typecheck." }, 200)
    : answer({ error: "model_error: overloaded_error request_id=req_011CVXyZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ" }, 500));
  const field = await wait(() => document.querySelector("textarea"));
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  const say = async (text) => {
    set.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    (await wait(() => { const b = document.querySelector("form button[type=submit]"); return b && !b.disabled ? b : null; }))?.click();
  };
  await say("What needs me right now, and which of the failed runs from last night should I look at first?");
  await wait(() => document.querySelector('[data-from="chat"] p'));
  await say("And the second one?");
  await wait(() => document.querySelector("[role=alert]"));
  await new Promise((r) => setTimeout(r, 150));
})()`;
/** Opens the list of recent chats in its panel, where the window is too narrow for the Chat page's column (below 1024px). */
const RECENT_CHATS = `(async () => {
  const wait = async (find) => { for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const el = find(); if (el) return el; } return null; };
  await wait(() => document.querySelector("textarea"));
  if (!document.querySelector("dialog[open]")) document.querySelector('[data-chat-actions] [aria-haspopup="dialog"]')?.click();
  await wait(() => document.querySelector("[data-chat-list] li"));
  await new Promise((r) => setTimeout(r, 150));
})()`;
/** The same list with the question that Remove asks about its longest title; asked again at each size, from the column or the panel. */
const REMOVE_CHAT = `(async () => {
  const wait = async (find) => { for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const el = find(); if (el) return el; } return null; };
  document.querySelector("dialog[open] [data-dialog-footer] button")?.click();
  await ${RECENT_CHATS};
  (await wait(() => document.querySelectorAll("[data-chat-list] li")[1]?.querySelector("[data-row-menu] button")))?.click();
  await wait(() => document.querySelector("[data-dialog-footer]"));
  await new Promise((r) => setTimeout(r, 150));
})()`;
const OPEN_DETAILS =`document.querySelectorAll("details").forEach((d) => (d.open = true))`;

async function main() {
  const only = process.argv.includes("--page") ? process.argv[process.argv.indexOf("--page") + 1] : null;
  const chrome = findChrome();
  if (!chrome) {
    console.error("check:responsive: no Chrome or Chromium found (set CHROME_PATH)");
    return 2;
  }
  const started = Date.now();
  const fixture = await startFixture();
  const enc = encodeURIComponent;
  const pages = [
    ...(await sidebarPages()),
    { name: "item", path: `items/${enc(fixture.pages.item)}` },
    // A long plan waiting for approval: its Approve stays inside the window (item-primary-top).
    { name: "item-plan", path: `items/${enc(fixture.pages.plan)}` },
    // A plan that changes no file here: Reject is the main button (design 09-dashboard-item-commands).
    { name: "item-plan-nothing", path: `items/${enc(fixture.pages.nothing)}` },
    { name: "item-phases", path: `items/${enc(fixture.pages.parent)}` },
    // The Tasks page's Work tab: the work tree, its state filters and the Coordinator card (in WebKit too, below).
    { name: "tasks-work", path: "tasks?tab=work" },
    { name: "tasks-cause", path: "tasks" },
    // Health's Runs tab: the worker process rows (checked by title-wrap), Failures and the Host sleeps rows.
    { name: "health-runs", path: "health?tab=runs" },
    // Health's Cost and Review tabs: Spend, Efficiency, the unreviewed merges and the improve report.
    { name: "health-cost", path: "health?tab=cost" },
    { name: "health-review", path: "health?tab=review" },
    // Health's Activity tab: the actors, the selected actor's About card and its recent actions.
    { name: "health-activity", path: "health?tab=activity" },
    { name: "transcript", path: `items/${enc(fixture.pages.item)}/runs/${enc(fixture.pages.run)}` },
    { name: "menu-top", path: "schedules" },
    { name: "menu-row", path: "schedules" },
    { name: "popover-week", path: "calendar" },
    { name: "popover-month", path: "calendar" },
    { name: "popover-more", path: "calendar" },
    // The Evals page of the fixture skill (two versions, the newer one current) with its Compare and SKILL.md diff
    // Cards, reached from Data in place (openEvals: a full load of evals/<skill> is a 404).
    { name: "evals", path: "data" },
    { name: "dialog-new-event", path: "calendar" },
    { name: "chat-error", path: "chat" },
    // The Chat page opened on an item waiting for the owner: its Needs-you decision above the conversation (09-dashboard-chat).
    // A stored chat opened by its address, beside the list of recent chats that marks it; and the list in its panel.
    { name: "chat-session", path: `chat?session=${enc(fixture.pages.chat)}` },
    { name: "popover-recent-chats", path: "chat" },
    { name: "popover-remove-chat", path: "chat" },
    { name: "chat-decision", path: `chat?item=${enc(fixture.pages.item)}` },
  ].filter((p) => only === null || p.name === only);
  const prepare = { ...PREPARE, evals: openEvals(fixture.pages.skill), "chat-error": CHAT_ERROR, "popover-recent-chats": RECENT_CHATS, "popover-remove-chat": REMOVE_CHAT };

  await rm(SHOTS, { recursive: true, force: true });
  await mkdir(SHOTS, { recursive: true });
  const passes = { url: fixture.url, prepare: (name) => prepare[name] };
  let chromeSecs;
  let webkitSecs;
  let results;
  try {
    // No mouse, as on GitHub's runners: a control that waits for hover is shown there, and is measured here too.
    const inChrome = await chromePass({ ...passes, pages, openDetails: OPEN_DETAILS, shots: SHOTS, start: () => launch(chrome, { mouse: false }) });
    chromeSecs = ((Date.now() - started) / 1000).toFixed(1);
    const webkitStarted = Date.now();
    const webkit = await webkitPass({ ...passes, pages, openDetails: OPEN_DETAILS, shots: SHOTS });
    webkitSecs = ((Date.now() - webkitStarted) / 1000).toFixed(1);
    results = [inChrome, webkit, await systemWebkitPass({ ...passes, pages: pages.filter((p) => p.name.startsWith("popover-")) })];
  } finally {
    await fixture.close();
  }
  const [inChrome, webkit, system] = results;
  const failures = results.flatMap((r) => r.failures);
  /** Findings of the rules in LIMITS.warnOnly: printed, never failing the check. */
  const warnings = results.flatMap((r) => r.warnings);
  if (webkit.skipped) console.log(`check:responsive: WebKit pass skipped: ${webkit.skipped}`);
  if (system.skipped) console.log(`check:responsive: system WebKit pass skipped: ${system.skipped}`);

  const secs = ((Date.now() - started) / 1000).toFixed(1);
  for (const line of warnings) console.log(`warn  ${line.replaceAll(ROOT, "")}`);
  if (warnings.length > 0) console.log(`check:responsive: ${warnings.length} warning(s) from ${LIMITS.warnOnly.join(", ")} (not failing)`);
  for (const line of failures) console.log(line.replaceAll(ROOT, ""));
  const summary = `${pages.length} pages x ${VIEWPORTS.length} viewports x ${THEMES.length} themes = ${inChrome.checks} checks in ${chromeSecs}s, WebKit ${WEBKIT_VIEWPORTS.length} viewports x ${THEMES.length} themes = ${webkit.checks} checks in ${webkitSecs}s, system WebKit ${SYSTEM_WEBKIT_VIEWPORTS.length} viewports = ${system.checks} checks, ${secs}s in all`;
  if (failures.length === 0) {
    console.log(`check:responsive: ok (${summary})`);
    return 0;
  }
  console.log(`check:responsive: ${failures.length} failure(s) (${summary}); screenshots in .playwright-mcp/responsive/`);
  return 1;
}

// Exits at once: a WebSocket to the killed Chrome can otherwise hold the process open for its close timeout.
process.exit(
  await main().catch((e) => {
    console.error(`check:responsive: ${e instanceof Error ? e.stack : String(e)}`);
    return 2;
  }),
);
