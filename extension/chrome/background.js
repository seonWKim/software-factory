// The service worker (design 09-my-day): wires Chrome's tab and alarm events to the filter and sender in sync.js.
// It keeps no state of its own; Chrome may stop it at any time, and everything it needs is in chrome.storage.local.

import { onAlarm, record, restore } from "./sync.js";

const deps = { chrome, fetch: (...args) => fetch(...args), now: () => new Date() };

/** The window the tab is in, or undefined when Chrome cannot say (the tab's own incognito flag still applies). */
async function windowOf(tab) {
  try {
    return await chrome.windows.get(tab.windowId);
  } catch {
    return undefined;
  }
}

async function recordTab(tab, kind) {
  await record(deps, tab, await windowOf(tab), { kind });
}

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.status === "complete" && tab.active) void recordTab(tab, "visit");
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then((tab) => recordTab(tab, "focus"), () => undefined);
});

chrome.alarms.onAlarm.addListener((alarm) => void onAlarm(deps, alarm));
chrome.runtime.onStartup.addListener(() => void restore(deps));
chrome.runtime.onInstalled.addListener(() => void restore(deps));
