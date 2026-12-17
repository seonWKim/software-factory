// Store contract types split out of src/core/coordination.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { DependencyKind } from "../types.js";
import type { DependencyState, SharedPath, SourceRef } from "../types.js";
import type { WorkItem } from "../types.js";
import { answersYes, proposedDependency } from "../dependency-proposal.js";

/**
 * `hold_policy` (design §5, issue #314): what a cost hold does. `hold` keeps the run queued until `/approve`;
 * `run_after_minutes` (the default, 120 minutes since 2026-11-23) claims it once it has been held `minutes`; `run`
 * claims it at once. Settable live.
 */
export type HoldPolicy = { mode: "hold" } | { mode: "run_after_minutes"; minutes: number } | { mode: "run" };

/** `hotspot_mode`: `policy` (default) lets a hotspot hold follow `hold_policy`; `hold` always keeps it held. */
export const HOTSPOT_MODES = ["policy", "hold"] as const;

export type HotspotMode = (typeof HOTSPOT_MODES)[number];

export interface CoordinationSettings {
  /** `max_coordination_cost`: a cost at or above it holds the run. */
  max_cost: number;
  /** `hotspot_paths`: files (or folders ending in `/`) with the fixed weight below. */
  hotspots: readonly string[];
  /** `hotspot_weight`: the fixed weight of a hotspot. */
  hotspot_weight: number;
  /** `mechanical_paths`: files (or folders ending in `/`) weighed `mechanical_weight`, never hotspots. */
  mechanical: readonly string[];
  /** `mechanical_weight`: above 0, below 1.0. */
  mechanical_weight: number;
  /** `generated`: files (or folders ending in `/`) a script writes; they weigh 0 and no hold names them. Absent: none. */
  generated?: readonly string[];
  /** `generated_command`: the argv that rebuilds the `generated` files after a merge took the branch side of them (design 05-merge-conflict). Absent: off. */
  generated_command?: readonly string[];
  /** `hold_policy`: what a cost hold does (issue #314). */
  hold_policy: HoldPolicy;
  /** `hotspot_mode`: whether a hold on a hotspot follows `hold_policy` or always stays held. */
  hotspot_mode: HotspotMode;
  /** `conflict_window_days`: the claim counts only conflicts recorded this many days before it (design 05-dependencies). */
  conflict_window_days: number;
}

/** A dependency link a source found, before the controller stores it as an edge. */
export interface DependencyLink {
  depends_on: string;
  kind: DependencyKind;
}

/** A cost: one decimal (4.0, 2.5), two when a mechanical weight needs them (2.75). */
export const fmt = (n: number) => n.toFixed(Number.isInteger(Math.round(n * 1000) / 100) ? 1 : 2);

export function list(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** A weight as written in a hold reason: 0.25, 1, 2.5. */
const weightText = (n: number) => String(Number(n.toFixed(2)));

function describePath(p: SharedPath): string {
  if (p.mechanical) {
    const times = p.conflicts === 0 ? "" : `, conflicted ${p.conflicts === 1 ? "once" : `${p.conflicts} times`}`;
    return `${p.path} (mechanical, ${weightText(p.weight)}${times})`;
  }
  if (p.conflicts > 0) return `${p.path} (conflicted ${p.conflicts === 1 ? "once" : `${p.conflicts} times`})`;
  return p.hotspot ? `${p.path} (hotspot)` : p.path;
}

/**
 * The hold reason the item's comment and the dashboard show, e.g.
 * `waiting for #92 to merge: both change src/worker/runner.ts (conflicted 6 times), cost 4.0 > 2.5`. A mechanical
 * path names its weight: `docs/design.md (mechanical, 0.25)`.
 */
export function holdReason(h: {
  holder_ref: string;
  shared: readonly SharedPath[];
  cost: number;
  threshold: number;
  fallback: boolean;
}): string {
  const op = h.cost > h.threshold ? ">" : "≥";
  const text = `waiting for ${h.holder_ref} to merge: both change ${list(h.shared.map(describePath))}, cost ${fmt(h.cost)} ${op} ${fmt(h.threshold)}`;
  return h.fallback
    ? `${text} (${h.holder_ref} is a PR opened before PR file lists were stored, so its allowed paths were used)`
    : text;
}

/** "#92" for an item of the same repository as `self` ("owner/repo#N" source ids), else the whole id. */
export function shortRef(id: string, self: string): string {
  const [repo, n] = id.split("#");
  return repo === self.split("#")[0] && n ? `#${n}` : id;
}

/**
 * How a hold names dependency `id`: its `label` (a local item's wi_ id, design 05-dependencies) when it has one, else
 * shortRef.
 */
export function dependencyRef(id: string, self: string, labels: ReadonlyMap<string, string> = new Map()): string {
  return labels.get(id) ?? shortRef(id, self);
}

/** The blocked_reason of a dependency hold: `waiting for #92 to merge` (and the others, if several). */
export function dependencyReason(open: readonly string[], self: string, labels?: ReadonlyMap<string, string>): string {
  return `waiting for ${list(open.map((d) => dependencyRef(d, self, labels)))} to merge`;
}

/**
 * A cycle through `start` in the dependency graph (source id → the source ids it depends on), as the ids in
 * order, starting and ending with `start`; null when there is none.
 */
export function findCycle(start: string, graph: ReadonlyMap<string, readonly string[]>): string[] | null {
  const seen = new Set<string>();
  const walk = (node: string, path: string[]): string[] | null => {
    for (const next of graph.get(node) ?? []) {
      if (next === start) return [...path, next];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(start, [start]);
}

export type DependencyVerdict =
  /** Every dependency merged (or there are none): nothing holds the item. */
  | { kind: "clear" }
  /** Still open: the item waits. */
  | { kind: "wait"; open: string[] }
  /** One closed without a merge: a human decides. */
  | { kind: "closed"; dependency: string }
  /** The item depends on itself through these ids: refused. */
  | { kind: "cycle"; cycle: string[] };

/** What an item's dependencies mean for it: a cycle first, then a dependency closed unmerged, then open ones. */
export function dependencyVerdict(
  self: string,
  edges: readonly { depends_on: string; state: DependencyState }[],
  graph: ReadonlyMap<string, readonly string[]>,
): DependencyVerdict {
  const cycle = findCycle(self, graph);
  if (cycle) return { kind: "cycle", cycle };
  const closed = edges.find((e) => e.state === "closed_unmerged");
  if (closed) return { kind: "closed", dependency: closed.depends_on };
  const open = edges.filter((e) => e.state === "open").map((e) => e.depends_on);
  return open.length > 0 ? { kind: "wait", open } : { kind: "clear" };
}

/**
 * What a source offers for dependencies (e.g. `Depends on` lines, sub-issues, blocked-by links). Optional:
 * a source without it gives no edges. The controller calls it outside the claim lock and stores the result.
 */
export interface DependencySource {
  /** The links of one source item, deduplicated by `depends_on` (the first kind found wins). */
  dependencyLinks(source: SourceRef): Promise<DependencyLink[]>;
  /** The state of a source item the store has no work item for. */
  dependencyState(depends_on: string): Promise<DependencyState>;
  /**
   * How a hold names `depends_on` when not as shortRef: the local source's wi_ id of the item (design
   * 05-dependencies). Optional: absent, or null, keeps shortRef. Reads only the store.
   */
  dependencyLabel?(depends_on: string): Promise<string | null>;
}

export function isDependencySource(x: object): x is DependencySource {
  const d = x as Partial<DependencySource>;
  return typeof d.dependencyLinks === "function" && typeof d.dependencyState === "function";
}

const DEPENDS_LINE = /^\s*(?:[-*]\s*)?depends\s+on\b\s*:?(.*)$/i;

/**
 * The text after `Depends on` on each such line of `text` (`Depends on: #12`, `depends on #12, #13`, `- Depends on
 * wi_abc`), in order. parseDependsOn reads `#N` refs from it, the local source wi_ and tk_ ids.
 */
export function dependsOnLines(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const m = DEPENDS_LINE.exec(line);
    return m ? [m[1]!] : [];
  });
}

/** A wi_ or tk_ id as `--depends-on`, `/hold` and a local `Depends on:` line take it. */
export const LOCAL_ID = /^(?:wi|tk)_[\w-]+$/;

/** How a `Depends on:` line names `dep`, the item localItemOf found for `id`: a tk_ id as given, else the item's full wi_ ID. */
export const dependsOnId = (id: string, dep: Pick<WorkItem, "id">): string => (id.startsWith("tk_") ? id : dep.id);

/**
 * The dependency edge of a local item (design 05-dependencies): a `Depends on: <id>` line in its problem, naming a
 * wi_ (work item) or tk_ (task) id. `task create --depends-on`, an approved yes to triage's "Depends on wi_X? yes/no"
 * and `/hold <id>` all write this one line; the local source reads it.
 */
export const dependsOnLine = (id: string): string => `Depends on: ${id}`;

/** The wi_ and tk_ ids on the `Depends on:` lines of `text`, in order, each once. */
export function dependsOnIds(text: string): string[] {
  return [...new Set(dependsOnLines(text).flatMap((l) => [...l.matchAll(/\b(?:wi|tk)_[\w-]+/g)].map((m) => m[0])))];
}

/** `text` with a `Depends on:` line for each of `ids` it does not name yet, after a blank line; `text` itself when none is missing. */
export function withDependsOn(text: string, ids: readonly string[]): string {
  const have = dependsOnIds(text);
  const missing = [...new Set(ids)].filter((id) => !have.includes(id));
  return missing.length === 0 ? text : [text.trimEnd(), missing.map(dependsOnLine).join("\n")].filter((t) => t !== "").join("\n\n");
}

/**
 * The ids a local item's `Depends on:` lines must name (design 05-dependencies, 2026-11-20): each item the owner
 * answered yes to in a dependency proposal (`answers`, the approval's), then each line of the request as filed
 * (`task create --depends-on`), which triage's spec replaces; never the item itself. None for an item of another source.
 */
export function wantedDependsOn(
  it: Pick<WorkItem, "id" | "source" | "issue_text">, answers: readonly { question: string; answer: string | null }[],
): string[] {
  if (it.source.type !== "local") return [];
  const yes = answers.flatMap((a) => {
    const id = proposedDependency(a.question);
    return id !== null && answersYes(a.answer) ? [id] : [];
  });
  return [...new Set([...yes, ...dependsOnIds(it.issue_text ?? "")])].filter((id) => id !== it.id);
}
