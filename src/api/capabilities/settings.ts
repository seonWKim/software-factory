// The settings capabilities (design 08-settings-page, 09-api-registry): settings.read (GET /api/v1/settings, the
// Settings page's rows), settings.capabilities (GET /api/v1/settings/capabilities, the page's Capabilities tab) and
// settings.write (POST /api/v1/settings: a set, reset, edit-file or project label, as `factory settings` takes it).
// The handlers stay in src/ui/settings-api.ts and src/ui/capabilities-api.ts. The registry's write route checks the
// pauses token, the same per-process token the page reads as csrf_token. settings.steps-hosts and
// settings.set-steps-hosts read and replace the owner's opt-in host list (`activity.steps_hosts`, design 08-activity):
// the hosts whose page steps activity.steps stores, empty by default; the Activity card on Settings → Integrations
// shows it. The write's input schema types the fields
// parseWrite reads; parseWrite still checks how they combine. The handlers are imported inside each run, so
// scripts/gen-api.mjs never loads them.

import type { ApiResult } from "../../ui/api.js";
import { type CapabilityCtx, type Declared, type Refusal, declare, refuse } from "../registry.js";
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

const HISTORY_OUTPUT = object({
  setting: optional(object({ key: string(), says: string(), value: string(), default_value: string(), description: string(), projects: array(jsonObject()) })),
  history: array(jsonObject()),
});

/** The roles a tool may be granted to and each capability source's row. */
const CAPABILITIES_OUTPUT = object({ as_of: string(), roles: array(string()), capabilities: array(jsonObject()) });

const WRITE_INPUT = object({
  action: optional(string()), key: optional(string()), value: optional(string()), project: optional(string()),
  learned: optional(boolean()), confirm: optional(boolean()),
});
/** The opt-in host list as both steps-hosts capabilities answer it. */
const STEPS_HOSTS = object({ hosts: array(string()) });
const stepsHosts = async (c: CapabilityCtx) => ({ hosts: [...(await (await import("../../ui/settings-api.js")).effectiveGlobal(c.d, "activity.steps_hosts")).value] });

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
    id: "settings.history", area: "settings", description: "The settings change history alone, newest first (seq, at, when and by in words, actor, key, project, old and new value), with an optional key filter. "
      + "With the key of a setting it also answers setting: the value in force now, who set it and when (says), its default and what it does. Read this for any question on a setting's value or on what the owner decided about it.",
    permission: "read", method: "GET", path: "/api/v1/settings/history", input: object({ key: optional(string()) }), output: HISTORY_OUTPUT,
    run: async (c, i) => asOutput<Infer<typeof HISTORY_OUTPUT>>(await (await import("../../ui/settings-api.js")).readSettingsHistory(c.d, i.key)),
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
  declare({
    id: "settings.steps-hosts", area: "settings",
    description: "The hosts whose page steps activity.steps stores (activity.steps_hosts); a subdomain of one is in too. Empty by default: no step is stored.",
    permission: "read", method: "GET", path: "/api/v1/settings/steps-hosts", input: object({}), output: STEPS_HOSTS,
    run: (c) => stepsHosts(c),
  }),
  declare({
    id: "settings.set-steps-hosts", area: "settings",
    description: "Replace the hosts whose page steps activity.steps stores: host names (no scheme, path or space), each once; stored lower case. [] stores none. 400 for a list that is not that, 403 for anyone but the owner.",
    permission: "owner", method: "POST", path: "/api/v1/settings/steps-hosts", input: STEPS_HOSTS, output: STEPS_HOSTS,
    run: async (c, i) => {
      const pauses = c.d.pauses; // write-routes.ts serves the registry's writes only with pauses wired
      if (pauses === undefined) return notFound();
      const [{ parseStepsHosts }, { ownerOf }] = await Promise.all([import("../../controller/settings/activity-steps-hosts.setting.js"), import("../../ui/rules-api.js")]);
      const who = await ownerOf(c.d, pauses, "changes the sites where steps are recorded");
      if ("error" in who) return refuse(403, who.error);
      let hosts: string[];
      try {
        hosts = parseStepsHosts(i.hosts);
      } catch (err) {
        return refuse(400, err instanceof Error ? err.message : String(err));
      }
      await c.d.store.setSettingOverride({ key: "activity.steps_hosts", project: "", value: JSON.stringify(hosts), actor: who.user });
      return stepsHosts(c);
    },
  }),
];
