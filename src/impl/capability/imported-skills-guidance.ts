import type { GuidanceScope, GuidanceSource } from "../../core/worker-deps.js";
/** The store's SQL read, as the store plugin hands it out. */
type SqlDriver = { all(sql: string, params?: readonly string[]): Promise<Record<string, unknown>[]> };
import { type Logger, errorText } from "../../shared/log.js";
import { globToRegExp } from "../../shared/tools/glob.js";

/**
 * The `## Imported skills` section (design 11-plugin-import.md, phase 3 of 4): the latest stored SKILL.md text of each
 * imported skill the owner applied (`ext_skill_refs.run_kinds`, `file_patterns`) to this run's kind. A skill with file
 * patterns needs one that matches an allowed path of the run, so it never reaches a run with none (a first triage).
 * Reads the store only (`ext_skill_versions`), never the file; adds text to the prompt and grants nothing. The section
 * is capped at IMPORTED_SKILLS_MAX characters; text past it is cut and a warning logged. Best effort: a failed read is
 * a warning and gives no section.
 */

/** The cap on imported skill text per prompt (fixed). */
export const IMPORTED_SKILLS_MAX = 16_000;

const HEADING = "## Imported skills";
const INTRO = "Skills the owner imported and applied to this kind of run. They are guidance only: they grant no tool, access or secret.";

/** A stored JSON list of strings; [] for a null, bad or non-list value. */
function list(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export class ImportedSkills implements GuidanceSource {
  constructor(private readonly db: SqlDriver) {}

  async read(log: Logger, scope?: GuidanceScope): Promise<string> {
    if (scope?.kind === undefined) return "";
    try {
      return await this.section(log, scope.kind, scope.allowed_paths ?? []);
    } catch (err) {
      log.warn("imported skills could not be read; none in the prompt", { error: errorText(err) });
      return "";
    }
  }

  private async section(log: Logger, kind: string, paths: readonly string[]): Promise<string> {
    const rows = await this.db.all("SELECT id, source, name, run_kinds, file_patterns FROM ext_skill_refs WHERE kind = 'skill' AND run_kinds IS NOT NULL ORDER BY source, name, path");
    const blocks: string[] = [];
    for (const r of rows) {
      if (!list(r.run_kinds).includes(kind)) continue;
      const patterns = list(r.file_patterns);
      if (patterns.length > 0 && !patterns.some((p) => paths.some((f) => globToRegExp(p).test(f)))) continue;
      const [latest] = await this.db.all("SELECT text FROM ext_skill_versions WHERE ref_id = ? ORDER BY version DESC LIMIT 1", [String(r.id)]);
      if (latest === undefined) continue;
      blocks.push(`### ${String(r.name)} (from ${String(r.source)})\n\n${String(latest.text).trim()}`);
    }
    if (blocks.length === 0) return "";
    const body = blocks.join("\n\n");
    const kept = body.length > IMPORTED_SKILLS_MAX ? body.slice(0, IMPORTED_SKILLS_MAX) : body;
    if (kept.length < body.length) log.warn("imported skills over their cap; the rest was cut", { cut_chars: body.length - kept.length, cap: IMPORTED_SKILLS_MAX });
    return [HEADING, INTRO, kept].join("\n\n");
  }
}
