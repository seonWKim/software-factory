// The Plugins page's capabilities and the model credential's (design 09-dashboard-settings, 11-plugin-import,
// docs/plugins): the plugins and skills discovered, the import of the user's own Claude Code and Codex configs, and the
// model credential's secret names and save. The handlers stay in src/ui/plugins-api.ts, plugins-import-api.ts and
// model-credential.ts; each run calls its handler through a dynamic import, so scripts/gen-api.mjs never loads it.
// plugins.import is the Plugins page's Import and `factory plugins import` for the page's sources and kinds (POST
// /api/v1/plugins/import, no hand-wired route). The registry's write route checks the pauses token, the same
// per-process token the page reads as csrf_token. Its input schema types the items as the page sends them; the handler
// keeps its own 400 for an empty or over-long list and its 403 when no factory user acts.

import type { ApiResult } from "../../ui/api.js";
import { type Declared, type Refusal, declare, refuse } from "../registry.js";
import { type Answer, wiredGet, wiredPost } from "../legacy.js";
import { array, jsonObject, object, oneOf, string } from "../schema.js";

const OUT = jsonObject();

const answer = async <T>(r: Promise<ApiResult>): Promise<T | Refusal> => (await import("../../ui/api.js")).answerOf<T>(await r);

const KIND = oneOf(["skill", "mcp_server"] as const);
const SOURCE = oneOf(["claude", "codex"] as const);

/** One selected item's outcome, with its rules (refused only) and its plain line (no hash). */
const RESULT = object({
  kind: KIND, source: SOURCE, name: string(),
  outcome: oneOf(["stored", "updated", "already_added", "refused", "not_found"] as const), rules: array(string()), line: string(),
});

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
    id: "plugins.import", area: "plugins",
    description: "Import the named skills and MCP servers (1 to 500 items) the user-level Claude Code and Codex configs hold, as `factory plugins import`: the server scans again "
      + "and stores each found item as a pointer (a skill's SKILL.md path and SHA-256, an MCP server's file, key and hash, pending), as the page's factory user. "
      + "Each result is stored, updated, already_added, refused (with its scan rules; nothing stored) or not_found; errors names each source whose config did not parse. "
      + "Starts, approves and grants nothing. 400 for an empty or over-long list; 403 when no factory user acts from the page.",
    permission: "owner", method: "POST", path: "/api/v1/plugins/import",
    input: object({ items: array(object({ kind: KIND, source: SOURCE, name: string() })) }),
    output: object({ results: array(RESULT), errors: array(object({ source: string(), message: string() })) }),
    run: async (c, i) => {
      const pauses = c.d.pauses; // write-routes.ts serves the registry's writes only with pauses wired
      if (pauses === undefined) return refuse(404, "Not found.");
      return answer((await import("../../ui/plugins-import-api.js")).writePluginsImport(c.d, pauses, i));
    },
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
