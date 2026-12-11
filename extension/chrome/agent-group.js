// The agent tab group (design 05-computer-use): while a desktop run works in Chrome, the tabs it creates or focuses sit
// in one coloured tab group titled "Gongbang"; at the run's end, or once its ends_at passes, the tabs are ungrouped and
// stay open. The factory's answer (computer.agent-active) holds only since and ends_at.
// The group id, the grouped tab ids and ends_at live in chrome.storage.local, so a restarted worker still ungroups them.

/** The fixed group title and colour. */
export const GROUP_TITLE = "Gongbang";
export const GROUP_COLOR = "blue";
export const AGENT_ACTIVE_PATH = "/api/v1/computer/agent-active";
/** Chrome's shortest alarm period: the answer is read this often (tab events group a tab at once). */
export const AGENT_POLL_MINUTES = 0.5;
export const AGENT_ALARM = "agent-active";
const KEY = "agent_group";
const EMPTY = { ends_at: null, group_id: null, tab_ids: [] };

async function load(deps) {
  const got = await deps.chrome.storage.local.get([KEY]);
  return { ...EMPTY, ...(got[KEY] ?? {}) };
}

const save = (deps, state) => deps.chrome.storage.local.set({ [KEY]: state });

/** True while a stored ends_at is still ahead of now. */
const live = (deps, state) => state.ends_at !== null && Date.parse(state.ends_at) > deps.now().getTime();

/** Ungroups the stored tabs that are still open (a closed tab is skipped) and clears the stored group. */
async function ungroup(deps, state) {
  const open = [];
  for (const id of state.tab_ids) {
    try {
      await deps.chrome.tabs.get(id);
      open.push(id);
    } catch {
      // The tab is closed.
    }
  }
  if (open.length > 0) {
    try {
      await deps.chrome.tabs.ungroup(open);
    } catch {
      // Chrome refused; the group goes away with its last tab.
    }
  }
}

/** Puts the tab in the group, creating or recolouring it; a group in another window is replaced by a new one. */
async function addToGroup(deps, state, tabId) {
  let groupId = null;
  if (state.group_id !== null) {
    try {
      groupId = await deps.chrome.tabs.group({ tabIds: [tabId], groupId: state.group_id });
    } catch {
      groupId = null;
    }
  }
  if (groupId === null) groupId = await deps.chrome.tabs.group({ tabIds: [tabId] });
  await deps.chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR });
  return groupId;
}

/**
 * Takes the factory's answer: `{ since, ends_at }` while a run is active, null when none is. An active answer is stored
 * with its ends_at; null ungroups the tabs. Returns whether the run is active.
 */
export async function applyActive(deps, active) {
  const state = await load(deps);
  if (active) {
    await save(deps, { ...state, ends_at: active.ends_at });
    return true;
  }
  if (state.tab_ids.length > 0) await ungroup(deps, state);
  await save(deps, EMPTY);
  return false;
}

/** Ungroups the tabs once the stored ends_at has passed (the crash backstop, and the factory not answering). */
export async function expire(deps) {
  const state = await load(deps);
  if (live(deps, state)) return true;
  if (state.tab_ids.length > 0 || state.ends_at !== null) await applyActive(deps, null);
  return false;
}

/** A tab created or focused: grouped while the stored run is active; past its ends_at the tabs are ungrouped instead. */
export async function onTab(deps, tabId) {
  const state = await load(deps);
  if (!live(deps, state)) {
    await expire(deps);
    return false;
  }
  if (state.tab_ids.includes(tabId)) return true;
  try {
    const group_id = await addToGroup(deps, state, tabId);
    await save(deps, { ...state, group_id, tab_ids: [...state.tab_ids, tabId] });
    return true;
  } catch {
    return false;
  }
}
