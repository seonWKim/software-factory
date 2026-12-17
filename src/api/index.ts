// The checked-in list of capability declaration files (design 09-api-registry, owner answer 2): one import per file
// in src/api/capabilities/, spread into DECLARATIONS. A new declaration file adds its line here;
// tests/api-registry.test.ts fails while a file is missing from this list or the list names a file that is gone.
// After a change, `npm run gen:api` rewrites docs/api/openapi.json and web/src/api/generated.ts.

import type { ServerDeps } from "../ui/server.js";
import { type Declared, type Registry, type RegistryDeps, buildRegistry } from "./registry.js";
import { ACTIVITY } from "./capabilities/activity.js";
import { APPEARANCE } from "./capabilities/appearance.js";
import { AUTOMATION } from "./capabilities/automation.js";
import { BROWSER } from "./capabilities/browser.js";
import { CALENDAR } from "./capabilities/calendar.js";
import { CHAT } from "./capabilities/chat.js";
// Helper files of chat.ts hold no declarations; they are listed so the file check stays whole.
import type {} from "./capabilities/chat-items.js";
import type {} from "./capabilities/chat-turn.js";
import { CHATS } from "./capabilities/chats.js";
import { COMMANDS } from "./capabilities/commands.js";
import { COMPUTER } from "./capabilities/computer.js";
import { CONTEXTS } from "./capabilities/contexts.js";
import { COORDINATOR } from "./capabilities/coordinator.js";
import { DATA } from "./capabilities/data.js";
import { EVALS } from "./capabilities/evals.js";
import { ITEMS } from "./capabilities/items.js";
import { ITEMS_DETAIL } from "./capabilities/items-detail.js";
import { LAND } from "./capabilities/land.js";
import { LOGS } from "./capabilities/logs.js";
import { OVERVIEW_BRIEF } from "./capabilities/overview-brief.js";
import { PAGES } from "./capabilities/pages.js";
import { PAUSES } from "./capabilities/pauses.js";
import { PLUGINS } from "./capabilities/plugins.js";
import { PROJECTS } from "./capabilities/projects.js";
import { PROPOSALS } from "./capabilities/proposals.js";
import { RULES } from "./capabilities/rules.js";
import { SCHEDULES } from "./capabilities/schedules.js";
import { SESSIONS } from "./capabilities/sessions.js";
import { SETTINGS } from "./capabilities/settings.js";
import { SETUP } from "./capabilities/setup.js";
import { STATUS } from "./capabilities/status.js";
import { SUGGESTIONS } from "./capabilities/suggestions.js";
import { MIGRATE } from "./capabilities/migrate.js";
import { PACKS } from "./capabilities/packs.js";
import { ROUTINES } from "./capabilities/routines.js";
import { SYSTEM_LOAD } from "./capabilities/system-load.js";
import { SYSTEM_PATH } from "./capabilities/system-path.js";
import { TASKS } from "./capabilities/tasks.js";

/** Every declared capability. */
export const DECLARATIONS: readonly Declared[] = [
  ...ACTIVITY,
  ...APPEARANCE,
  ...AUTOMATION,
  ...BROWSER,
  ...CALENDAR,
  ...CHAT,
  ...CHATS,
  ...COMMANDS,
  ...COMPUTER,
  ...CONTEXTS,
  ...COORDINATOR,
  ...DATA,
  ...EVALS,
  ...ITEMS,
  ...ITEMS_DETAIL,
  ...LAND,
  ...LOGS,
  ...OVERVIEW_BRIEF,
  ...PAGES,
  ...PAUSES,
  ...PLUGINS,
  ...PROJECTS,
  ...PROPOSALS,
  ...RULES,
  ...SCHEDULES,
  ...SESSIONS,
  ...SETTINGS,
  ...SETUP,
  ...STATUS,
  ...SUGGESTIONS,
  ...SYSTEM_LOAD,
  ...MIGRATE,
  ...PACKS,
  ...ROUTINES,
  ...SYSTEM_PATH,
  ...TASKS,
];

export const REGISTRY: Registry = buildRegistry(DECLARATIONS);

/** The registry a server answers from: a test's own (`api_registry`), else the declared one. */
export const registryOf = (d: ServerDeps & RegistryDeps): Registry => d.api_registry ?? REGISTRY;

// The running chat turns of this process (never shared between replicas): a drain waits for them, then aborts the rest.
const running = new Set<{ abort: () => void; done: Promise<void> }>();

/** Registers a running chat turn; the returned function ends it. */
export function trackTurn(abort: () => void): () => void {
  let end!: () => void;
  const turn = { abort, done: new Promise<void>((resolve) => { end = resolve; }) };
  running.add(turn);
  return () => { running.delete(turn); end(); };
}

/** A drain's wait for this process's running chat turns: until none runs or `ms` passes (by `clock`), then the rest are aborted (they end failed, restarted). */
export async function drainChatTurns(clock: ServerDeps["clock"], ms: number): Promise<void> {
  const all = () => Promise.all([...running].map((t) => t.done));
  const quit = new AbortController();
  await Promise.race([all(), clock.sleep(ms, quit.signal).catch(() => undefined)]);
  quit.abort();
  for (const t of running) t.abort();
  await all();
}
