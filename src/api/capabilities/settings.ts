// The settings capabilities (design 08-settings-page, 09-api-registry): settings.read (GET /api/v1/settings, the
// Settings page's rows), settings.capabilities (GET /api/v1/settings/capabilities, the page's Capabilities tab) and
// settings.write (POST /api/v1/settings: a set, reset, edit-file or project label, as `factory settings` takes it).
// The handlers stay in src/ui/settings-api.ts and src/ui/capabilities-api.ts. The registry's write route checks the
// pauses token, the same per-process token the page reads as csrf_token. The write's input schema types the fields
// parseWrite reads; parseWrite still checks how they combine. The handlers are imported inside each run, so
// scripts/gen-api.mjs never loads them.

import type { ApiResult } from "../../ui/api.js";
import { type Declared, type Refusal, declare, refuse } from "../registry.js";
import { type Infer, array, boolean, jsonObject, nullable, object, optional, string } from "../schema.js";

const answer = async <T>(r: Promise<ApiResult>): Promise<T | Refusal> => (await import("../../ui/api.js")).answerOf<T>(await r);
const notFound = (): Refusal => refuse(404, "Not found.");
/** A read handler's answer as its output schema types it: the handler's rows are interfaces, the schema's JSON objects. */
const asOutput = <T>(value: unknown): T => value as T;

/** The Settings page's rows as readSettings answers them: each row a JSON object, its strings withheld. */
const SETTINGS_OUTPUT = object({
  as_of: string(), csrf_token: string(), repo: string(), project: nullable(string()), project_keys: array(string()),
  keys: array(jsonObject()), pr_only: array(jsonObject()), file_keys: nullable(jsonObject()), integrations: array(jsonObject()),
  ignored: array(jsonObject()), history: array(jsonObject()), auto_stop: nullable(jsonObject()),
});

/** The roles a tool may be granted to and each capability source's row. */
const CAPABILITIES_OUTPUT = object({ as_of: string(), roles: array(string()), capabilities: array(jsonObject()) });

const WRITE_INPUT = object({
  action: optional(string()), key: optional(string()), value: optional(string()), project: optional(string()),
  learned: optional(boolean()), confirm: optional(boolean()),
});
/** The CLI's lines; an edit-file also answers the filed item and its branch, for the page's Merge button. */
const WRITE_OUTPUT = object({ ok: boolean(), lines: array(string()), item: optional(string()), branch: optional(string()) });

export const SETTINGS: readonly Declared[] = [
  declare({
    id: "settings.read", area: "settings", description: "Every settable key with its value, source and per-project values, the file-only keys, integrations, ignored rows and the change history.",
    permission: "read", method: "GET", path: "/api/v1/settings", input: object({}), output: SETTINGS_OUTPUT,
    run: async (c) => {
      const s = c.d.settings;
      if (s === undefined) return notFound();
      return asOutput<Infer<typeof SETTINGS_OUTPUT>>(await (await import("../../ui/settings-api.js")).readSettings(c.d, s));
    },
  }),
  declare({
    id: "settings.capabilities", area: "settings", description: "Every capability source (plugins, skills, MCP servers) with what it gives, and the roles a tool may be granted to.",
    permission: "read", method: "GET", path: "/api/v1/settings/capabilities", input: object({}),
    output: CAPABILITIES_OUTPUT,
    run: async (c) => {
      const s = c.d.settings;
      if (s === undefined) return notFound();
      return asOutput<Infer<typeof CAPABILITIES_OUTPUT>>(await (await import("../../ui/capabilities-api.js")).readCapabilities(c.d, s));
    },
  }),
  declare({
    id: "settings.write", area: "settings", description: "Set or reset a settable key (globally or for a project), file an edit of a file-only key, or store the project's label.",
    permission: "owner", method: "POST", path: "/api/v1/settings", input: WRITE_INPUT, output: WRITE_OUTPUT,
    run: async (c, body) => {
      const s = c.d.settings; // write-routes.ts serves the registry's writes only with pauses wired
      if (c.d.pauses === undefined || s === undefined) return notFound();
      return answer((await import("../../ui/settings-api.js")).writeSettings(c.d, s, body));
    },
  }),
];
