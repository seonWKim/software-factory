// The service worker (design 09-my-day): wires Chrome's tab, alarm, message and permission events to the filters and
// sender in sync.js, and polls for confirmed runs with the runner in run.js while it is awake.
// It keeps no state of its own; Chrome may stop it at any time, and everything it needs is in chrome.storage.local.

import { onTab } from "./agent-group.js";
import { onRunAlarm, startPolling } from "./run.js";
import { onAlarm, onStepMessage, record, restore, syncContentScripts } from "./sync.js";

const deps = {
  chrome, fetch: (...args) => fetch(...args), now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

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

// The tabs a desktop run creates or focuses join the agent group while it is active (agent-group.js).
chrome.tabs.onCreated.addListener((tab) => void onTab(deps, tab.id).catch(() => undefined));
chrome.tabs.onActivated.addListener(({ tabId }) => void onTab(deps, tabId).catch(() => undefined));

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.status === "complete" && tab.active) void recordTab(tab, "visit");
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then((tab) => recordTab(tab, "focus"), () => undefined);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void onAlarm(deps, alarm);
  void onRunAlarm(deps, alarm);
});
chrome.runtime.onStartup.addListener(() => void restore(deps));
chrome.runtime.onInstalled.addListener(() => void restore(deps));

// A step from content.js: sync.js checks the sender and its window, the pause and the opt-in list before queueing it.
chrome.runtime.onMessage.addListener((msg, sender) => {
  void onStepMessage(deps, msg, sender);
});

// Access to a host given or taken back in the popup or in Chrome's settings: register the content script again.
chrome.permissions.onAdded.addListener(() => void syncContentScripts(deps).catch(() => undefined));
chrome.permissions.onRemoved.addListener(() => void syncContentScripts(deps).catch(() => undefined));

// Every 10 seconds while the worker is awake, and on the run alarm (every 30 seconds) that wakes it: claim a confirmed run and run it in a new tab (run.js).
startPolling(deps);
