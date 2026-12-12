// The context folder capabilities (design 08-contexts, 09-api-registry): contexts.list reads the effective list the
// chat reads, contexts.set replaces the owner's runtime list (the `contexts` setting). The Settings page's Contexts
// section and `factory contexts` call only these two. The effective list is the stored setting when it holds a list,
// each entry checked again with the load rules (contextsConfig) at every read, else the file's list as the load
// checked it (null: no override); contexts_enabled still switches each one by name (enabledContexts). contexts.set
// checks every entry with the load rules first and writes nothing when one is refused, naming it and why; it stores
// each entry's checked real path. Nothing here writes into a context folder: the only write is the setting row.
// The built-in factory context (compose.ts, the factory repo at origin/main) is in `on` unless contexts_enabled
// switches it off by name, with no config; it is not in `all`, so contexts.list and contexts.set never list or store it.
// Code outside src/api/ is imported inside each run, so scripts/gen-api.mjs never loads it.

import type { ContextReader, ContextsCheck } from "../../core/contexts.js"; import type { ContextEntry } from "../../shared/config-types.js";
import type { ServerDeps } from "../../ui/server.js";
import { type Declared, declare, refuse } from "../registry.js";
import { array, boolean, nullable, object, oneOf, optional, string } from "../schema.js";

declare module "../../ui/settings-api.js" {
  interface UiSettings {
    /**
     * The file's checked `contexts`, the reader the context tools read with, and what the load checks need (compose.ts
     * buildUiParts), so a runtime list is checked as the load checks the file's, and the built-in factory context
     * (`builtin`, on by default; the reader routes its paths to the git reader). Absent: no context tools.
     */
    contexts?: { entries: readonly ContextEntry[]; reader: ContextReader; check: ContextsCheck; builtin?: ContextEntry };
  }
}

/** Where the effective list comes from: the config file (no override stored) or the owner's runtime setting. */
const SOURCES = ["file", "settings"] as const;

/**
 * The effective contexts: every checked one (`all`) and those on (`on`, after contexts_enabled; the built-in first,
 * and an owner entry of the same name left off), and where the list comes from.
 */
export async function effectiveContexts(d: ServerDeps): Promise<{ source: (typeof SOURCES)[number]; all: ContextEntry[]; on: ContextEntry[] }> {
  const ctx = d.settings?.contexts;
  if (ctx === undefined) return { source: "file", all: [], on: [] };
  const [{ contextsConfig, enabledContexts }, { effectiveGlobal }] = await Promise.all([import("../../core/contexts.js"), import("../../ui/settings-api.js")]);
  const stored = (await effectiveGlobal(d, "contexts")).value;
  const all = stored === null ? [...ctx.entries] : contextsConfig(stored, ctx.check).contexts;
  const builtin = ctx.builtin, candidates = builtin === undefined ? all : [builtin, ...all.filter((e) => e.name !== builtin.name)];
  return { source: stored === null ? "file" : "settings", all, on: enabledContexts(candidates, (await effectiveGlobal(d, "contexts_enabled")).value) };
}

/** contexts.list's answer, which contexts.set gives after its write too. */
async function listed(d: ServerDeps) {
  const { source, all, on } = await effectiveContexts(d);
  return { source, contexts: all.map((e) => ({ name: e.name, path: e.path, enabled: e.enabled, on: on.includes(e) })) };
}

const ENTRY = object({ name: string(), path: string(), enabled: boolean(), on: boolean() });

export const CONTEXTS: readonly Declared[] = [
  declare({
    id: "contexts.list", area: "contexts", permission: "read", method: "GET", path: "/api/v1/contexts",
    description: "The context folders the chat reads: each one's name, real path, its enabled field and whether it is on (contexts_enabled may switch it by name), "
      + "and whether the list comes from the config file or the owner's runtime setting.",
    input: object({}),
    output: object({ source: oneOf(SOURCES), contexts: array(ENTRY) }),
    run: (c) => listed(c.d),
  }),
  declare({
    id: "contexts.files", area: "contexts", permission: "read", method: "GET", path: "/api/v1/contexts/files",
    description: "The files of the context folders that are on, by name: each one's context and path in it, as context_read takes them. "
      + "q: the words the name or path must hold, case-insensitive; without it, the files nearest the top of each folder. At most 20 rows, a match in the file's own name first. "
      + "Reads names only, never a file's text; hidden files and folders, node_modules and credential files are left out, and only the first 10,000 names of a very large folder are looked at.",
    input: object({ q: optional(string()) }),
    output: object({ files: array(object({ context: string(), path: string() })) }),
    run: async (c, i) => {
      const reader = c.d.settings?.contexts?.reader;
      if (reader === undefined) return { files: [] };
      const { contextFiles } = await import("../../core/contexts.js");
      return { files: await contextFiles(reader, c.d.scanner, (await effectiveContexts(c.d)).on, i.q ?? "", c.now) };
    },
  }),
  declare({
    id: "contexts.set", area: "contexts", permission: "owner", method: "POST", path: "/api/v1/contexts", reversible: true, // contexts.set again, or null, puts any list back
    description: "Replace the owner's runtime list of context folders (name, path absolute or ~/, enabled default true); the next chat turn reads it, with no restart. "
      + "Every entry is checked with the load rules first: one refused entry (missing folder, the home folder, an overlap with the repo, the state folder or a denied path, a name given twice) "
      + "refuses the whole list (400, naming each refused entry and why) and writes nothing. Each entry is stored with its real path. contexts null goes back to the config file's list. "
      + "403 for anyone but the owner.",
    input: object({ contexts: nullable(array(object({ name: string(), path: string(), enabled: optional(boolean()) }))) }),
    output: object({ source: oneOf(SOURCES), contexts: array(ENTRY) }),
    run: async (c, i) => {
      const s = c.d.settings, pauses = c.d.pauses; // write-routes.ts serves the registry's writes only with pauses wired
      if (s?.contexts === undefined || pauses === undefined) return refuse(404, "Not found.");
      const [{ contextsConfig }, { ownerOf }] = await Promise.all([import("../../core/contexts.js"), import("../../ui/rules-api.js")]);
      const who = await ownerOf(c.d, pauses, "changes the context folders");
      if ("error" in who) return refuse(403, who.error);
      if (i.contexts === null) {
        await c.d.store.resetSettingOverride({ key: "contexts", project: "", actor: who.user });
      } else {
        const checked = contextsConfig(i.contexts, s.contexts.check);
        if (checked.problems.length > 0) return refuse(400, `Nothing was saved: ${checked.problems.map((p) => p.replace(/; it stays off$/, "")).join("; ")}.`);
        const value = JSON.stringify(checked.contexts.map(({ name, path, enabled }) => ({ name, path, enabled })));
        await c.d.store.setSettingOverride({ key: "contexts", project: "", value, actor: who.user });
      }
      return listed(c.d);
    },
  }),
];
