// The popup (design 09-my-day): pairing (paste the token once), the status (paired, paused or not connected), the
// pause button, and for steps either an Allow button per opted-in host the extension has no access to yet (steps_scope
// "listed") or one Allow all sites button (steps_scope "all"). The work is in sync.js, so the popup and the tests share it.

import { ALL_SITES, DEFAULT_BASE, originsFor, pair, setPaused, status, stepsView } from "./sync.js";

const deps = { chrome, fetch: (...args) => fetch(...args), now: () => new Date() };

/** What each status reads as. */
export const STATUS_TEXT = { paired: "Paired", paused: "Paused", not_connected: "Not connected" };

const $ = (id) => document.getElementById(id);

async function show() {
  const now = await status(deps);
  $("status").textContent = STATUS_TEXT[now];
  $("pause").textContent = now === "paused" ? "Resume" : "Pause";
  await showHosts();
}

/** Chrome asks the owner only from a click, so the request comes first, before any other await; then the popup redraws. */
const ask = (origins) => chrome.permissions.request({ origins }).then(() => undefined, () => undefined).finally(() => show());

/**
 * Under scope "all", the one Allow all sites button (All sites allowed, disabled, once granted). Under "listed", one row
 * per opted-in host: Allowed, or an Allow button that asks Chrome for that host's access. The worker's
 * permissions.onAdded listener registers the content script; the popup only redraws.
 */
async function showHosts() {
  const { scope, hosts: access, allSites } = await stepsView(deps);
  const all = scope === "all";
  $("steps").hidden = !all && access.length === 0;
  $("allow-all").hidden = !all;
  $("allow-all").textContent = allSites ? "All sites allowed" : "Allow all sites";
  $("allow-all").disabled = allSites;
  $("hosts").replaceChildren(...access.map(({ host, granted }) => {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = host;
    li.append(name);
    if (granted) {
      const done = document.createElement("span");
      done.textContent = "Allowed";
      li.append(done);
    } else {
      const allow = document.createElement("button");
      allow.type = "button";
      allow.textContent = "Allow";
      allow.addEventListener("click", () => ask(originsFor(host)));
      li.append(allow);
    }
    return li;
  }));
}

$("pair").addEventListener("submit", async (e) => {
  e.preventDefault();
  await pair(deps, $("token").value, $("base").value || DEFAULT_BASE);
  $("token").value = "";
  await show();
});

$("allow-all").addEventListener("click", () => ask(ALL_SITES));

$("pause").addEventListener("click", async () => {
  await setPaused(deps, (await status(deps)) !== "paused");
  await show();
});

chrome.storage.local.get("base").then(({ base }) => {
  $("base").value = base ?? DEFAULT_BASE;
});
void show();
