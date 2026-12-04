// The popup (design 09-my-day): pairing (paste the token once), the status (paired, paused or not connected), the
// pause button, and an Allow button per opted-in host the extension has no access to yet. The work is in sync.js, so
// the popup and the tests share it.

import { DEFAULT_BASE, originsFor, pair, setPaused, status, stepHostsAccess } from "./sync.js";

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

/** One row per opted-in host: Allowed, or an Allow button that asks Chrome for that host's access. */
async function showHosts() {
  const access = await stepHostsAccess(deps);
  $("steps").hidden = access.length === 0;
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
      // Chrome asks the owner only from a click, so the request comes first, before any other await. The worker's
      // permissions.onAdded listener registers the content script; the popup only redraws.
      allow.addEventListener("click", () => {
        chrome.permissions.request({ origins: originsFor(host) }).then(() => undefined, () => undefined).finally(() => show());
      });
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

$("pause").addEventListener("click", async () => {
  await setPaused(deps, (await status(deps)) !== "paused");
  await show();
});

chrome.storage.local.get("base").then(({ base }) => {
  $("base").value = base ?? DEFAULT_BASE;
});
void show();
