// The checked-in list of capability declaration files (design 09-api-registry, owner answer 2): one import per file
// in src/api/capabilities/, spread into DECLARATIONS. A new declaration file adds its line here;
// tests/api-registry.test.ts fails while a file is missing from this list or the list names a file that is gone.
// After a change, `npm run gen:api` rewrites docs/api/openapi.json and web/src/api/generated.ts.

import type { ServerDeps } from "../ui/server.js";
import { type Declared, type Registry, type RegistryDeps, buildRegistry } from "./registry.js";
import { ACTIVITY } from "./capabilities/activity.js";
import { CHAT } from "./capabilities/chat.js";
import { COORDINATOR } from "./capabilities/coordinator.js";
import { ITEMS } from "./capabilities/items.js";
import { PLUGINS } from "./capabilities/plugins.js";
import { SCHEDULES } from "./capabilities/schedules.js";
import { SETTINGS } from "./capabilities/settings.js";
import { TASKS } from "./capabilities/tasks.js";

/** Every declared capability. */
export const DECLARATIONS: readonly Declared[] = [...ACTIVITY, ...CHAT, ...COORDINATOR, ...ITEMS, ...PLUGINS, ...SCHEDULES, ...SETTINGS, ...TASKS];

export const REGISTRY: Registry = buildRegistry(DECLARATIONS);

/** The registry a server answers from: a test's own (`api_registry`), else the declared one. */
export const registryOf = (d: ServerDeps & RegistryDeps): Registry => d.api_registry ?? REGISTRY;
