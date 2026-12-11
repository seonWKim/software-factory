// The golden gate's caller on a merge (design 06-measurement, eval on change). The local merge (the local-merge unit's
// mergeLocal) reads `status`: the change's changed prompt files (`prompt:<file>`), role descriptors (`role:<name>`) and
// other gate files (`gate:<path>`) become entities, each file's text on the item's branch its content, and their stored
// verdicts decide. While a verdict is missing the merge refuses. The golden-gate controller unit's replay step calls
// `start` for each item waiting for a merge whose replay is due: it claims the change's replay in the store (a cursor,
// so one replica runs it), and checkChange replays the cases, stores each verdict (every replica sees it) and blocks a
// regressed item on a human (`eval_regression`). The replay never runs inside the merge unit.

import { loadRoles } from "../../runtime/index.js";
import type { FactoryStore, WorkItem } from "../units/support.js";
import { EVAL_REGRESSION, type GoldenEntity, type GoldenGateDeps, type ReplayResult, checkChange, fingerprint, gateState } from "./golden-gate.js";

/** Posts on the item (the outbox unit's `comment`), keyed. */
type Comment = (it: WorkItem, key: string, body: string) => Promise<unknown>;

/** A change's golden gate as stored (GoldenMergeGate.status): nothing to check or all passed, a replay still to run, or a regression. */
export type GoldenStatus = { state: "clear" } | { state: "pending"; entities: string[] } | { state: "regression"; entities: string[]; failing_cases: string[] };

/** The golden gate a merge waits on (ControllerDeps.golden), built in compose by goldenMergeGate. */
export interface GoldenMergeGate {
  /** The stored verdicts of the change's prompt, role and gate files at their text on `branch`; replays nothing. */
  status(it: WorkItem, branch: string): Promise<GoldenStatus>;
  /** The replay action: claims the change's replay in the store while it runs (one per change content across replicas), replays its due cases, stores their verdicts and releases the claim. Never throws. */
  start(it: WorkItem, branch: string, comment: Comment): Promise<void>;
}

declare module "../../core/controller-deps.js" {
  interface ControllerDeps {
    /**
     * The golden gate on a merge (design 06-measurement, eval on change): the local merge reads its stored verdicts
     * before its merge; the golden-gate unit's step starts the replay while one is due. Absent: no `golden` block in factory.config.json, the gate is off.
     */
    golden?: GoldenMergeGate | undefined;
  }
}

/** A claim older than this is a replay that died: the next merge claims it again. */
const STALE_MS = 60 * 60_000;

export interface MergeGateParts extends Pick<GoldenGateDeps, "golden" | "rolesDir"> {
  store: GoldenGateDeps["store"] & Pick<FactoryStore, "getCursor" | "advanceCursor">;
  /** The time, in ms (the controller's clock). */
  now(): number;
  /** Logs a replay that failed (it is claimed again once stale). */
  warn(msg: string, fields: Record<string, string>): void;
  /** Whether a repo-relative path is on the gate list (core/improver's isGatePath). */
  isGatePath(path: string): boolean;
  /** The gate-list paths a change touched, as the merge's gate-list hold selects them (core/merge-gate's mergeGatePaths, with its pr_files cap). */
  gatePaths(it: Pick<WorkItem, "pr_files" | "allowed_paths">): string[];
  /** A file's text on `branch`, or null when there is none (deleted, a folder, no way to read it). */
  read(branch: string, path: string): Promise<string | null>;
  /** checkChange's replay, with `prompts` (each changed prompt file's text, by file name) in place of the base's prompts. */
  replay(role: string, ids: readonly string[], replays: number, prompts: Readonly<Record<string, string>>): Promise<{ cases: readonly ReplayResult[] }>;
  /** Each role's name and prompt file (default: the discovered role descriptors). */
  roles?(): Promise<{ all(): readonly { name: string; prompt: string }[] }>;
}

const PROMPT_FILE = /^prompts\/([^/]+\.md)$/;
const ROLE_FILE = /^src\/worker\/roles\/([^/]+)\.role\.ts$/;

/** A changed path as a repo-relative file: trimmed, no leading `./` or `/`; null for a glob or a folder (an allowed path that names no one file). */
const fileOf = (path: string): string | null => {
  const p = path.trim().replace(/^(?:\.\/|\/)+/, "");
  return p === "" || p.endsWith("/") || /[*?[\]{}]/.test(p) ? null : p;
};

/** The entity a changed file is: `prompt:<file>`, `role:<name>`, `gate:<path>` for any other gate path, or null for none. */
export function entityOf(path: string, isGatePath: (p: string) => boolean): string | null {
  const p = fileOf(path);
  if (p === null) return null;
  const prompt = PROMPT_FILE.exec(p)?.[1], role = ROLE_FILE.exec(p)?.[1];
  return prompt ? `prompt:${prompt}` : role ? `role:${role}` : isGatePath(p) ? `gate:${p}` : null;
}

/**
 * The change's changed set: the gate-list paths the merge's gate-list hold selects (mergeGatePaths, which falls back to
 * the allowed paths when `pr_files` is unknown or may be cut at its cap), plus the role descriptor files among its
 * `pr_files` (its allowed paths when `pr_files` is unknown).
 */
const changedSet = (it: Pick<WorkItem, "pr_files" | "allowed_paths">, gatePaths: MergeGateParts["gatePaths"]): string[] => {
  const files = it.pr_files !== null && it.pr_files.length > 0 ? it.pr_files : it.allowed_paths;
  return [...gatePaths(it), ...files.filter((p) => ROLE_FILE.test(fileOf(p) ?? ""))];
};

/** The merge's golden gate from its parts. A change that touches no prompt, role or gate file reads nothing and replays nothing. */
export function goldenMergeGate(parts: MergeGateParts): GoldenMergeGate {
  const entitiesOf = async (it: WorkItem, branch: string) => {
    const entities: GoldenEntity[] = [];
    for (const path of new Set(changedSet(it, parts.gatePaths).map(fileOf))) {
      const id = path === null ? null : entityOf(path, parts.isGatePath);
      // A file that cannot be read (deleted, unsafe for the sandbox) is no entity: the merge never throws on it.
      const content = id === null || path === null ? null : await parts.read(branch, path).catch(() => null);
      if (id !== null && content !== null) entities.push({ id, content });
    }
    return entities;
  };
  const rolePrompt = async () => {
    const roles = (await (parts.roles ?? loadRoles)()).all();
    return (role: string) => roles.find((r) => r.name === role)?.prompt ?? null;
  };
  return {
    async status(it, branch): Promise<GoldenStatus> {
      const entities = await entitiesOf(it, branch);
      if (entities.length === 0) return { state: "clear" };
      const s = await gateState({ rolesDir: parts.rolesDir, rolePrompt: await rolePrompt(), store: parts.store }, entities);
      const regressed = s.verdicts.filter((v) => v.verdict === "regression");
      if (regressed.length > 0) return { state: "regression", entities: regressed.map((v) => v.entity_id), failing_cases: [...new Set(regressed.flatMap((v) => v.failing_cases))] };
      return s.pending.length > 0 ? { state: "pending", entities: s.pending } : { state: "clear" };
    },
    async start(it, branch, comment) {
      const cursor = `golden_replay:${it.id}`;
      let claim: string | null = null;
      try {
        const entities = await entitiesOf(it, branch);
        if (entities.length === 0) return;
        const key = fingerprint(entities.map((e) => `${e.id}@${fingerprint(e.content)}`).sort().join("\n"));
        const raw = await parts.store.getCursor(cursor);
        const held = raw === null ? null : (JSON.parse(raw) as { key?: string; at?: number });
        if (held?.key === key && parts.now() - (held.at ?? 0) < STALE_MS) return;
        claim = JSON.stringify({ key, at: parts.now() });
        if (!(await parts.store.advanceCursor(cursor, raw, claim))) return;
        // Read under the claim: an entity already stored at its content (a replay that just ended) is not replayed again.
        const roles = await rolePrompt();
        const { pending } = await gateState({ rolesDir: parts.rolesDir, rolePrompt: roles, store: parts.store }, entities);
        const due = entities.filter((e) => pending.includes(e.id));
        if (due.length === 0) return;
        // Every changed prompt's branch text, so a due role's replay runs the branch's prompts.
        const prompts = Object.fromEntries(entities.filter((e) => e.id.startsWith("prompt:")).map((e) => [e.id.slice("prompt:".length), e.content]));
        const r = await checkChange({
          golden: parts.golden, rolesDir: parts.rolesDir, store: parts.store, comment, rolePrompt: roles,
          replay: (role, ids, n) => parts.replay(role, ids, n, prompts),
        }, it, due);
        if (r.unreplayed.length > 0) parts.warn("golden replay errored on every case; the merge waits", { work_item_id: it.id, entities: r.unreplayed.join(",") });
        if (r.outcome === "pass" && r.verdicts.length > 0 && r.unreplayed.length === 0) await comment(it, `golden-pass:${key.slice(0, 16)}`, `The golden cases of ${r.verdicts.map((v) => `\`${v.entity_id}\``).join(", ")} pass. Run \`factory merge ${it.id}\` to merge.`);
      } catch (err) {
        parts.warn("golden replay failed", { work_item_id: it.id, error: err instanceof Error ? err.message : String(err) });
      } finally {
        // Released once the replay ends, passed or failed: the claim only guards a running replay. Another item can
        // overwrite the entity's one verdict row, and this change's next `pending` must then replay again at once.
        if (claim !== null) await parts.store.advanceCursor(cursor, claim, JSON.stringify({ key: "", at: 0 })).catch(() => false);
      }
    },
  };
}

/**
 * The merge's golden check, a read of the stored verdicts only (it replays nothing): null when the change may merge;
 * otherwise the refusal. A regression names its failing cases; an entity with no verdict at its content names itself.
 */
export async function goldenRefusal(gate: Pick<GoldenMergeGate, "status">, it: WorkItem, branch: string): Promise<string | null> {
  const s = await gate.status(it, branch);
  if (s.state === "clear") return null;
  const names = s.entities.map((e) => `\`${e}\``).join(", ");
  if (s.state === "regression") return `the change regressed its golden cases (\`${EVAL_REGRESSION}\`): ${names}; failing: ${s.failing_cases.map((c) => `\`${c}\``).join(", ")}`;
  return `${names} has no stored golden verdict at its current content yet (eval on change); the golden replay step runs its cases, then run \`factory merge ${it.id}\` again`;
}
