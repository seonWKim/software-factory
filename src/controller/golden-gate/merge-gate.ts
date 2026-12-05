// The golden gate's caller on a merge (design 06-measurement, eval on change). Before the local merge (the local-merge
// unit's mergeLocal) lands a change, it waits on this action: the change's changed prompt files (`prompt:<file>`), role
// descriptors (`role:<name>`) and other gate files (`gate:<path>`) become entities, each file's text on the item's
// branch its content, and checkChange replays their cases, stores each verdict in the store (so every replica sees it)
// and blocks a regressed item on a human (`eval_regression`). The merge unit then reads the stored verdicts: the replay
// runs here, never in the unit.

import { join } from "node:path";
import { goldenConfig } from "../../core/config.js";
import type { GoldenMergeGate } from "../../core/controller-deps.js";
import { isGatePath } from "../../core/improver.js";
import { type GoldenPlugins, type GoldenRunDeps, buildGoldenRunDeps, runCases } from "../../golden.js";
import { fillPrompt } from "../../load-config.js";
import { ROLES_DIR, loadRoles } from "../../runtime/index.js";
import type { Sandbox } from "../../shared/sandbox.js";
import type { GoldenFingerprint, WorkItem } from "../units/support.js";
import { EVAL_REGRESSION, type GoldenEntity, type GoldenGateDeps, type ReplayResult, checkChange, fingerprint } from "./golden-gate.js";

/** Posts on the item (the outbox unit's `comment`), keyed. */
type Comment = (it: WorkItem, key: string, body: string) => Promise<unknown>;

export type { GoldenMergeGate };

export interface MergeGateParts extends Pick<GoldenGateDeps, "golden" | "rolesDir" | "store"> {
  /** Whether a repo-relative path is on the gate list (core/improver's isGatePath). */
  isGatePath(path: string): boolean;
  /** A file's text on `branch`, or null when there is none (deleted, a folder, no way to read it). */
  read(branch: string, path: string): Promise<string | null>;
  /** checkChange's replay, with `prompts` (each changed prompt file's text, by file name) in place of the base's prompts. */
  replay(role: string, ids: readonly string[], replays: number, prompts: Readonly<Record<string, string>>): Promise<{ cases: readonly ReplayResult[] }>;
  /** Each role's name and prompt file (default: the discovered role descriptors). */
  roles?(): Promise<{ all(): readonly { name: string; prompt: string }[] }>;
}

const PROMPT_FILE = /^prompts\/([^/]+\.md)$/;
const ROLE_FILE = /^src\/worker\/roles\/([^/]+)\.role\.ts$/;

/** The entity a changed file is: `prompt:<file>`, `role:<name>`, `gate:<path>` for any other gate path, or null for none. */
export function entityOf(path: string, isGatePath: (p: string) => boolean): string | null {
  const p = path.trim().replace(/^(?:\.\/|\/)+/, "");
  const prompt = PROMPT_FILE.exec(p)?.[1], role = ROLE_FILE.exec(p)?.[1];
  return prompt ? `prompt:${prompt}` : role ? `role:${role}` : isGatePath(p) ? `gate:${p}` : null;
}

/** The files a change touched: its `pr_files`, or with none stored its allowed paths (as the merge's gate-list hold reads them). */
const changedFiles = (it: Pick<WorkItem, "pr_files" | "allowed_paths">): readonly string[] => (it.pr_files !== null && it.pr_files.length > 0 ? it.pr_files : it.allowed_paths);

/** The merge's golden gate from its parts. A change that touches no prompt, role or gate file reads nothing and replays nothing. */
export function goldenMergeGate(parts: MergeGateParts): GoldenMergeGate {
  return {
    async replay(it, branch, comment) {
      const entities: GoldenEntity[] = [];
      const prompts: Record<string, string> = {};
      for (const path of new Set(changedFiles(it))) {
        const id = entityOf(path, parts.isGatePath);
        const content = id === null ? null : await parts.read(branch, path);
        if (id === null || content === null) continue;
        entities.push({ id, content });
        if (id.startsWith("prompt:")) prompts[id.slice("prompt:".length)] = content;
      }
      if (entities.length === 0) return [];
      const roles = (await (parts.roles ?? loadRoles)()).all();
      await checkChange({
        golden: parts.golden, rolesDir: parts.rolesDir, store: parts.store, comment,
        rolePrompt: (role) => roles.find((r) => r.name === role)?.prompt ?? null,
        replay: (role, ids, n) => parts.replay(role, ids, n, prompts),
      }, it, entities);
      return entities.map((e) => ({ id: e.id, fingerprint: fingerprint(e.content) }));
    },
    verdict: (entity_id) => parts.store.getGoldenFingerprint(entity_id),
  };
}

/**
 * The merge's golden check: waits on the gate's replay of `it` on `branch`, then reads each checked entity's stored
 * verdict. The refusal names the failing cases when any entity's verdict at its current content is a regression; null otherwise.
 */
export async function goldenRefusal(gate: GoldenMergeGate, it: WorkItem, branch: string, comment: Comment): Promise<string | null> {
  const regressed: GoldenFingerprint[] = [];
  for (const e of await gate.replay(it, branch, comment)) {
    const v = await gate.verdict(e.id);
    if (v?.verdict === "regression" && v.fingerprint === e.fingerprint) regressed.push(v);
  }
  if (regressed.length === 0) return null;
  const failing = [...new Set(regressed.flatMap((v) => v.failing_cases))];
  return `the change regressed its golden cases (\`${EVAL_REGRESSION}\`): ${regressed.map((v) => `\`${v.entity_id}\``).join(", ")}; failing: ${failing.map((c) => `\`${c}\``).join(", ")}`;
}

/**
 * The local merge's golden gate (ControllerDeps.golden; design 06-measurement, eval on change), or undefined with no
 * `golden` block in factory.config.json (the gate off). A replay runs on golden run's parts (buildGoldenRunDeps, as
 * `factory golden run`), built on the first replay; a changed prompt file's text on the branch, filled as at load,
 * replaces the base's. Each changed file is read on the branch through the sandbox; with no way to read it, nothing.
 */
export function goldenGate(
  p: GoldenPlugins,
  loaded: Parameters<typeof buildGoldenRunDeps>[1] & { file: unknown },
  store: MergeGateParts["store"],
  sandbox: Pick<Sandbox, "readLocalFile">,
): GoldenMergeGate | undefined {
  const golden = goldenConfig(loaded.file);
  if (golden === null) return undefined;
  const fill = (text: string) => fillPrompt(text, loaded.config.repo, loaded.plugins.forge ?? "local", loaded.config.toolchain);
  let built: Promise<GoldenRunDeps> | undefined;
  const replay: MergeGateParts["replay"] = async (role, ids, replays, prompts) => {
    const d = await (built ??= buildGoldenRunDeps(p, loaded));
    return runCases({ ...d, prompt: async (f) => (prompts[f] === undefined ? d.prompt(f) : fill(prompts[f])) }, { role, ids, replays });
  };
  const read = async (branch: string, path: string) => (await sandbox.readLocalFile?.({ repo: loaded.config.repo.path, ref: branch, path }))?.text ?? null;
  return goldenMergeGate({ golden, rolesDir: join(loaded.root, ROLES_DIR), store, isGatePath, read, replay });
}
