// The popup (design 09-my-day): pairing (paste the token once), the status (paired, paused or not connected) and the
// pause button. The work is in sync.js, so the popup and the tests share it.

import { DEFAULT_BASE, pair, setPaused, status } from "./sync.js";

const deps = { chrome, fetch: (...args) => fetch(...args), now: () => new Date() };

/** What each status reads as. */
export const STATUS_TEXT = { paired: "Paired", paused: "Paused", not_connected: "Not connected" };

const $ = (id) => document.getElementById(id);

async function show() {
  const now = await status(deps);
  $("status").textContent = STATUS_TEXT[now];
  $("pause").textContent = now === "paused" ? "Resume" : "Pause";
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
