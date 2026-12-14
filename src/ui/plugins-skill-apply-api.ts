// POST /api/v1/plugins/skills/apply (plugins.skills.apply, design 11-plugin-import): the owner chooses the run kinds an
// imported skill applies to and the file patterns it matches. Stored on the skill's row; no run reads them yet.
// Unlike refresh and remove, a missing row, and a command's row, answer 200 `absent` and write nothing.

import { basename, dirname } from "node:path";
import { GRANT_RUN_KINDS } from "../shared/config-types.js";
import { globToRegExp } from "../shared/tools/glob.js";
import type { ApiDeps, ApiResult } from "./api.js";
import type { UiPauses } from "./pause-api.js";
import { Withholder } from "./withhold.js";

export const MAX_FILE_PATTERNS = 20;

const bad = (error: string): ApiResult => ({ status: 400, value: { error } });

/** The body's run kinds (duplicates dropped, order kept) and file patterns, or the 400 that names what is wrong. */
function choices(o: Record<string, unknown>): { run_kinds: string[]; file_patterns: string[] } | string {
  const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null);
  const kinds = strings(o.run_kinds), patterns = strings(o.file_patterns);
  if (kinds === null) return "run_kinds must be a list of run kinds";
  if (patterns === null) return "file_patterns must be a list of glob patterns";
  const known: readonly string[] = GRANT_RUN_KINDS;
  const unknown = kinds.find((k) => !known.includes(k));
  if (unknown !== undefined) return `run kind "${unknown}" is not one of ${GRANT_RUN_KINDS.join(", ")}`;
  if (patterns.length > MAX_FILE_PATTERNS) return `file_patterns has ${patterns.length} entries; at most ${MAX_FILE_PATTERNS}`;
  for (const p of patterns) {
    try {
      globToRegExp(p);
    } catch {
      return `file pattern "${p}" is not a valid glob`;
    }
  }
  return { run_kinds: [...new Set(kinds)], file_patterns: patterns };
}

/** plugins.skills.apply: 400 for a bad key, run kind or pattern, 403 with no factory user, 200 `applied` or `absent`. */
export async function writeSkillApply(d: Pick<ApiDeps, "store" | "scanner" | "clock">, p: Pick<UiPauses, "principal">, body: unknown): Promise<ApiResult> {
  // Loaded here, not at the top: the route files stay independent of each other and of the store adapter (RFC 0023 R1).
  const { refKey } = await import("./plugins-import-api.js");
  const key = refKey(body);
  if (typeof key === "string") return bad(key);
  const picked = choices(body as Record<string, unknown>);
  if (typeof picked === "string") return bad(picked);
  if ((await p.principal()) === null) return { status: 403, value: { error: "No factory user acts from this page: link your local account or set cli_user." } };
  const { applySkillRef } = await import("../import/skill-apply.js");
  const r = await applySkillRef(d.store, () => d.clock.now().toISOString(), key.source, key.path, picked.run_kinds, picked.file_patterns);
  const w = new Withholder(d.scanner);
  const name = (await w.plain(r?.name ?? basename(dirname(key.path)))).text;
  if (r === null) return { status: 200, value: { outcome: "absent", name, source: key.source, line: `absent skill ${name} from ${key.source}` } };
  const kinds = picked.run_kinds.length === 0 ? "no run" : picked.run_kinds.join(", ");
  return { status: 200, value: { outcome: "applied", name, source: r.source, line: `applied skill ${name} from ${r.source}: ${kinds}` } };
}
