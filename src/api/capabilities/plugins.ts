// The plugins capabilities (design 11-plugin-import, 09-api-registry): plugins.import, the Plugins page's Import and
// `factory plugins import` for the page's sources and kinds (POST /api/v1/plugins/import). The handler stays in
// src/ui/plugins-import-api.ts (writePluginsImport); its read, GET /api/v1/plugins/import, is still hand-wired in
// src/ui/read-routes.ts. The registry's write route checks the pauses token, the same per-process token the page reads
// as csrf_token. The input schema types the items as the page sends them; the handler keeps its own 400 for an empty
// or over-long list and its 403 when no factory user acts. The handler is imported inside the run, so
// scripts/gen-api.mjs never loads it.

import type { ApiResult } from "../../ui/api.js";
import { type Declared, type Refusal, declare, refuse } from "../registry.js";
import { array, object, oneOf, string } from "../schema.js";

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
];
