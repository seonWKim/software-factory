// The Plugins page's capabilities and the model credential's (design 09-dashboard-settings, docs/plugins): the plugins and
// skills discovered, the import of the user's own Claude Code and Codex configs, and the model credential's secret names
// and save. The handlers stay in src/ui/plugins-api.ts, plugins-import-api.ts and model-credential.ts; each run calls the
// one its hand-wired route calls (src/api/legacy.ts), through a dynamic import.
import { type Declared, declare, refuse } from "../registry.js";
import { type Answer, hasPauses, wiredGet, wiredPost } from "../legacy.js";
import { array, jsonObject, object } from "../schema.js";

const OUT = jsonObject();

export const PLUGINS: readonly Declared[] = [
  declare({
    id: "plugins.list", area: "plugins", permission: "read", method: "GET", path: "/api/v1/plugins",
    description: "The Plugins page: the plugins and skills the factory discovered, which are selected and which can be written; 404 on a server with no settings.",
    input: object({}), output: OUT,
    run: wiredGet(async (d) => (await import("../../ui/plugins-api.js")).readPlugins(d)),
  }),
  declare({
    id: "plugins.import-list", area: "plugins", permission: "read", method: "GET", path: "/api/v1/plugins/import",
    description: "The skills and MCP servers of the user's own Claude Code and Codex configs that the factory could import. The page reads them behind its CSRF token, since they list files of the user's home folder; "
      + "a call here (the chat's call_feature) is refused with 403 and reads nothing.",
    input: object({}), output: OUT,
    run: () => refuse(403, "Listing the configs to import needs the page's CSRF token: use the Plugins page."),
  }),
  declare({
    id: "plugins.import", area: "plugins", permission: "owner", method: "POST", path: "/api/v1/plugins/import",
    description: "Import the selected items (each kind, source and name, 1 to the handler's limit) as the page's factory user; the answer lists each item's outcome. 400 for a bad list, 403 for anyone but the owner.",
    input: object({ items: array(jsonObject()) }), output: OUT,
    run: wiredPost(hasPauses, async (d, i: Answer) => (await import("../../ui/plugins-import-api.js")).writePluginsImport(d, d.pauses!, i)),
  }),
  declare({
    id: "model.credential-read", area: "model", permission: "read", method: "GET", path: "/api/v1/model-credential",
    description: "The model credential dialog's secret names (never a value) and the page's CSRF token; 404 on a server with no credential dialog.",
    input: object({}), output: OUT,
    run: wiredGet(async (d) => (await import("../../ui/model-credential.js")).readModelCredential(d)),
  }),
  declare({
    id: "model.credential-write", area: "model", permission: "owner", method: "POST", path: "/api/v1/model-credential",
    description: "Save the model credential (values: secret name to value); the next worker tick that sees it ends the model-stall pause. 400 for a bad body, 403 for anyone but the owner, 404 on a server with no credential dialog.",
    input: object({ values: jsonObject() }), output: OUT,
    run: wiredPost((d) => d.settings?.modelCredential !== undefined, async (d, i: Answer) => {
      const { writeModelCredential } = await import("../../ui/model-credential.js"), { ownerOf } = await import("../../ui/rules-api.js");
      const pauses = d.pauses;
      return writeModelCredential(d, pauses ? (does) => ownerOf(d, pauses, does) : null, i);
    }),
  }),
];
