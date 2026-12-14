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
import { PAUSES } from "./capabilities/pauses.js";
import { PLUGINS } from "./capabilities/plugins.js";
import { PROJECTS } from "./capabilities/projects.js";
import { PROPOSALS } from "./capabilities/proposals.js";
import { RULES } from "./capabilities/rules.js";
import { SCHEDULES } from "./capabilities/schedules.js";
import { SESSIONS } from "./capabilities/sessions.js";
import { SETTINGS } from "./capabilities/settings.js";
import { STATUS } from "./capabilities/status.js";
import { SUGGESTIONS } from "./capabilities/suggestions.js";
import { SYSTEM } from "./capabilities/system.js";
import { TASKS } from "./capabilities/tasks.js";

/** Every declared capability. */
export const DECLARATIONS: readonly Declared[] = [
  ...ACTIVITY, ...APPEARANCE, ...AUTOMATION, ...BROWSER, ...CALENDAR, ...CHAT, ...CHATS, ...COMMANDS, ...COMPUTER, ...CONTEXTS, ...COORDINATOR, ...DATA, ...EVALS, ...ITEMS, ...ITEMS_DETAIL, ...LAND, ...LOGS, ...OVERVIEW_BRIEF, ...PAUSES, ...PLUGINS, ...PROJECTS, ...PROPOSALS, ...RULES, ...SCHEDULES, ...SESSIONS, ...SETTINGS, ...STATUS, ...SUGGESTIONS, ...SYSTEM, ...TASKS,
];

export const REGISTRY: Registry = buildRegistry(DECLARATIONS);

/** The registry a server answers from: a test's own (`api_registry`), else the declared one. */
export const registryOf = (d: ServerDeps & RegistryDeps): Registry => d.api_registry ?? REGISTRY;
