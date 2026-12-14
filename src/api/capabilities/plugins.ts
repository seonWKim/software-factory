// The Plugins page's capabilities and the model credential's (design 09-dashboard-plugins, 11-plugin-import,
// docs/plugins): the plugins and skills discovered, the import of the user's own Claude Code and Codex configs, and the
// model credential's secret names and save. The handlers stay in src/ui/plugins-api.ts, plugins-import-api.ts and
// model-credential.ts; each run calls its handler through a dynamic import, so scripts/gen-api.mjs never loads it.
// plugins.import is the Plugins page's Import and `factory plugins import` for the page's sources and kinds (POST
// /api/v1/plugins/import, no hand-wired route). The registry's write route checks the pauses token, the same
// per-process token the page reads as csrf_token. Its input schema types the items as the page sends them; the handler
// keeps its own 400 for an empty or over-long list and its 403 when no factory user acts.

import { type Declared, declare, refuse } from "../registry.js";
import { type Answer, answered, wiredGet, wiredPost } from "../legacy.js";
import { array, jsonObject, object, oneOf, string } from "../schema.js";

const OUT = jsonObject();

const KIND = oneOf(["skill", "mcp_server"] as const);
const SOURCE = oneOf(["claude", "codex"] as const);

/** One selected item's outcome, with its rules (refused only) and its plain line (no hash). */
const RESULT = object({
  kind: KIND, source: SOURCE, name: string(),
  outcome: oneOf(["stored", "updated", "already_added", "refused", "not_found"] as const), rules: array(string()), line: string(),
});

/** A skill ref's key and what refresh and remove answer: the outcome, the skill's name and source, the scan rules (refused only) and a plain line. */
const SKILL_REF = object({ source: string(), path: string() });
const SKILL_REF_RESULT = object({
  outcome: oneOf(["current", "updated", "refused", "removed", "absent"] as const), name: string(), source: string(), rules: array(string()), line: string(),
});

/** What apply takes and answers: the skill's key, the run kinds and file patterns, and the outcome with a plain line. */
const SKILL_APPLY = object({ source: string(), path: string(), run_kinds: array(string()), file_patterns: array(string()) });
const SKILL_APPLY_RESULT = object({ outcome: oneOf(["applied", "absent"] as const), name: string(), source: string(), line: string() });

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
      return answered((await import("../../ui/plugins-import-api.js")).writePluginsImport(c.d, pauses, i));
    },
  }),
  declare({
    id: "plugins.skills.text", area: "plugins", permission: "read", method: "GET", path: "/api/v1/plugins/skills/text",
    description: "The text of one skill settings.capabilities lists (name), for the owner to send with a chat message: its SKILL.md without the front matter. "
      + "400 for a text over 16,000 characters, 404 for a name no skill has (a command or a tool is not a skill), 409 for an imported skill whose file changed since its import.",
    input: object({ name: string() }), output: object({ name: string(), text: string() }),
    run: async (c, i) => {
      const s = c.d.settings;
      if (s === undefined) return refuse(404, "Not found.");
      const r = await (await import("../../ui/capabilities-api.js")).readSkillText(c.d.store, s, i.name);
      return "error" in r ? refuse(r.status, r.error) : r;
    },
  }),
  declare({
    id: "plugins.skills.refresh", area: "plugins", permission: "owner", method: "POST", path: "/api/v1/plugins/skills/refresh",
    description: "Refresh one imported skill, keyed by its source and SKILL.md path, as `factory plugins skills refresh <path>`: the file's SHA-256 is the row's, answers current and writes nothing; "
      + "changed, the import path runs (egress scan first, a finding refuses and changes nothing; then the row is updated and the next version kept). A missing SKILL.md is refused and the row stays. "
      + "403 when no factory user acts; 404 for an unknown source and path (a command is not a skill).",
    input: SKILL_REF, output: SKILL_REF_RESULT,
    run: async (c, i) => {
      const pauses = c.d.pauses;
      if (pauses === undefined) return refuse(404, "Not found.");
      return answered((await import("../../ui/plugins-import-api.js")).writeSkillRefresh(c.d, pauses, i));
    },
  }),
  declare({
    id: "plugins.skills.remove", area: "plugins", permission: "owner", method: "POST", path: "/api/v1/plugins/skills/remove",
    description: "Remove one imported skill's ref row, keyed by its source and SKILL.md path, as `factory plugins skills remove <path>`: the file and the stored versions stay. "
      + "Answers removed, or absent (ok) when no row; writes nothing then. 403 when no factory user acts; 404 when the row is a command.",
    input: SKILL_REF, output: SKILL_REF_RESULT,
    run: async (c, i) => {
      const pauses = c.d.pauses;
      if (pauses === undefined) return refuse(404, "Not found.");
      return answered((await import("../../ui/plugins-import-api.js")).writeSkillRemove(c.d, pauses, i));
    },
  }),
  declare({
    id: "plugins.skills.apply", area: "plugins", permission: "owner", method: "POST", path: "/api/v1/plugins/skills/apply",
    description: "Choose where one imported skill applies, keyed by its source and SKILL.md path, as `factory plugins skills apply <path> --run <kind,...> [--files <glob,...>]`: the run kinds (from GRANT_RUN_KINDS; empty applies to no run) "
      + "and up to 20 file patterns (each must compile as a glob; empty matches every file), stored on the row; no run reads them yet. "
      + "Answers applied, or absent (ok) when no skill row (a command's row too); writes nothing then. 400 for an unknown run kind or a bad pattern; 403 when no factory user acts.",
    input: SKILL_APPLY, output: SKILL_APPLY_RESULT,
    run: async (c, i) => {
      const pauses = c.d.pauses;
      if (pauses === undefined) return refuse(404, "Not found.");
      return answered((await import("../../ui/plugins-skill-apply-api.js")).writeSkillApply(c.d, pauses, i));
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
