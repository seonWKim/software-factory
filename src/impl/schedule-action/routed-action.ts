// The `routed` ScheduleAction (design 08-schedules, docs/plugins/schedule-action.md): hands each fired occurrence
// to the route of its schedule's action kind (build, agent, feedback, improve or check_page;
// src/controller/units/schedule/plugins/), bound to ports over the store, the agent runner and the egress scanner. An agent call gets exactly the read-only
// tools Read, Glob and Grep and, on a runner that exposes broker tools, the status read FACTORY_READ_TOOL, in a fresh detached checkout, with deny_paths and no writable path, unless the route
// passes the run its schedule's grants handed out (a feedback schedule's, by ScheduleGrantBroker in
// src/core/schedule-grants.ts, which compose binds): then that run's tools, broker tools, repo and writable paths.
// A run with a writable path gets its checkout as a read-only path, so a harness that allows writes in its workdir (claude-code) still lets
// Write and Edit reach only the writable paths. Every answer is scanned before it is stored or filed (G5). The token cap is the claim pass's (src/core/schedule.ts): an
// occurrence over it never reaches this action.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { Contexts } from "../../plugin-api.js";
import type { ActionPorts, AgentAnswer } from "../../controller/units/schedule/plugins/ports.js";
import type { Schedule } from "../../shared/stores/schedule.js";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { FactoryReadTool, FactoryReads, GrantBrokerDeps } from "../../core/schedule-grants.js";
import type { ToolSpec } from "../../shared/tools/types.js";
import { type RunId, type Timestamp, type WorkItemId, usageTokens } from "../../shared/types.js";
import type { ScheduleAction } from "../../interfaces/schedule-action.js";
import type { Clock } from "../../interfaces/clock.js";
import type { EgressScanner } from "../../shared/egress-scanner.js";
import type { FactoryStore } from "../../interfaces/factory-store.js";
import type { Loaded } from "../../load-config.js";
import type { ServerDeps } from "../../ui/server.js";
import type { UiSettings } from "../../ui/settings-api.js";

/** What ScheduleGrantBroker reads and runs on this machine: core may not import node's I/O (tests/boundaries.test.ts). Compose adds the tools and the status read. */
export const nodeGrantDeps: Omit<GrantBrokerDeps, "tools" | "read"> = {
  exists: existsSync,
  mkdir: async (p) => void (await mkdir(p, { recursive: true })),
  exec: (file, args, signal) => new Promise((res, rej) => {
    execFile(file, [...args], { timeout: 30_000, maxBuffer: 1_000_000, ...(signal ? { signal } : {}) }, (err, stdout) => (err ? rej(err) : res(stdout)));
  }),
};

/**
 * The read port compose binds for schedule.factory_read (design 08-schedules-actions): a GET capability called over the
 * deps the dashboard reads it with, so each gives its own answer: `lease_ms` ranks a running run with a stale heartbeat
 * stuck, and the Settings give overview.brief its project and review_time. Each answer is withheld. The api, ui and
 * config modules load on the first call, so this adapter adds no import cycle to compose.
 */
export function statusRead(loaded: Pick<Loaded, "file" | "config">, d: { store: FactoryStore; clock: Clock; scanner: EgressScanner }): GrantBrokerDeps["read"] {
  return async (id, input) => {
    const [{ callCapability }, { REGISTRY }, { Withholder }, ui, { settingsBase }, { uiUserId }] = await Promise.all([
      import("../../api/registry.js"), import("../../api/index.js"), import("../../ui/withhold.js"), import("../../ui/settings-api.js"),
      import("../../core/settings-base.js"), import("../../config-values.js"),
    ]);
    const { owner, name } = loaded.config.repo;
    const settings: UiSettings = {
      base: settingsBase(loaded), repo: { owner, name }, actor: uiUserId(loaded.file.ui) ?? "anonymous",
      resolveProject: ui.storeProjectResolver(d.store, { owner, name }), csrfToken: ui.newCsrfToken(),
    };
    const deps: Pick<ServerDeps, "store" | "clock" | "scanner" | "lease_ms" | "settings"> = { ...d, lease_ms: loaded.config.lease_ms, settings };
    return callCapability(REGISTRY, deps as ServerDeps, id, input, new Withholder(d.scanner));
  };
}

/**
 * The read-only paths of a schedule run with a writable path: its checkout, so a harness that allows writes in its workdir (claude-code) lets
 * Write and Edit reach only the run's writable paths. A checkout that holds or lies in a denied path would lose that
 * rule in the harness (a read-only path never overlaps one): it throws, before any agent starts. Node's path, not
 * core's: an adapter imports no core value (tests/architecture/kinds.test.ts).
 */
export function readOnlyCheckout(workdir: string, deny_paths: readonly string[]): string[] {
  const w = resolve(workdir);
  const inside = (a: string, b: string) => { const r = relative(b, a); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  if (deny_paths.some((d) => inside(w, resolve(d)) || inside(resolve(d), w))) throw new Error(`the schedule's checkout ${w} overlaps a denied path`);
  return [w];
}

/** The only tools a schedule's agent gets, all of capability `read`. */
export const SCHEDULE_AGENT_TOOLS: readonly string[] = ["Read", "Glob", "Grep"];
/** The most characters of an answer kept on the run row. */
export const OUTPUT_CHARS = 20_000;

/** How far back a closed item still counts as known to a feedback run: its topic was just handled. */
export const KNOWN_CLOSED_DAYS = 14;
/** The most known items listed, to keep a prompt small. */
export const KNOWN_ITEMS_MAX = 200;
/** The most items each store read takes before keeping the project's. */
const KNOWN_ITEMS_READ = 1000;

const SYSTEM_PROMPT = "You run a scheduled task on this repository. You can read files and search them (Read, Glob, Grep); you cannot change, run or send anything. Answer the task below.";
/** The status read tool (FACTORY_READ_TOOL) and its reads (FACTORY_READS), typed as core's so the compiler keeps them equal: an adapter imports no core value. */
const FACTORY_READ_TOOL: FactoryReadTool = "schedule.factory_read";
const FACTORY_READS: FactoryReads = ["overview.brief", "items.list", "items.merged", "schedules.today"];
/** Added to SYSTEM_PROMPT when the run gets FACTORY_READ_TOOL: the four status reads it answers, by id. */
const STATUS_READS_PROMPT = `You can also read the factory's status with ${FACTORY_READ_TOOL}, giving one id: ${FACTORY_READS.join(", ")}. `
  + "overview.brief is the status digest (what needs the owner, what is stuck, what merged today), items.list the work items, items.merged the recent merges (input hours) and schedules.today what each schedule did today. No other id is answered.";

type Ctx = Contexts["schedule_action"];

/** The source ID of `schedule_id`'s occurrence at `occurrence_at`: `2026-11-23T00:00:00.000Z` → `schedule-<id>-20261123T000000Z`. */
export const occurrenceSourceId = (schedule_id: string, occurrence_at: string): string => `schedule-${schedule_id}-${occurrence_at.replace(/[-:]|\.\d+/g, "")}`;

/** `tools` narrowed to SCHEDULE_AGENT_TOOLS, in that order; throws, before any agent starts, when one is missing or not read-only. */
export function readOnlyTools(tools: readonly ToolSpec[]): ToolSpec[] {
  return SCHEDULE_AGENT_TOOLS.map((name) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool || tool.capability !== "read") throw new Error(`the schedule agent needs the read-only tool ${name}`);
    return tool;
  });
}

export class RoutedScheduleAction implements ScheduleAction {
  constructor(private readonly c: Ctx) {}

  async run(schedule: Schedule, occurrence_at: Timestamp): Promise<void> {
    if (schedule.action === null) throw new Error(`schedule ${schedule.id} has no action`);
    const route = this.c.routes[schedule.action.kind];
    if (!route) throw new Error(`schedule ${schedule.id} has an unknown action kind ${schedule.action.kind}`);
    await route({ id: schedule.id, title: schedule.title, settings: schedule.action.settings }, occurrence_at, this.ports(schedule, occurrence_at));
  }

  private ports(schedule: Schedule, occurrence_at: Timestamp): ActionPorts {
    const { store, scanner, project } = this.c;
    return {
      occurrence_id: occurrenceSourceId(schedule.id, occurrence_at),
      fileItem: async ({ source_id, title, body }) => {
        if (!(await scanner.scan("comment", `${title}\n\n${body}`)).clean) return null;
        const source = { type: "local", id: source_id, link: `local:${source_id}` };
        const { item, created } = await store.createWorkItem(
          { source, title, requester_id: schedule.created_by, project, problem: `${title}\n\n${body}`.trim(), resources: [source.link] },
          { kind: "system", id: "system:schedule" },
          { enqueue: { kind: "triage", idempotency_key: `${source.type}:${source.id}:triage` } },
        );
        return { id: item.id, created };
      },
      ask: (i) => this.ask(schedule, occurrence_at, i),
      record: (r) => store.recordScheduleRunResult(schedule.id, occurrence_at, r),
      knownItems: () => this.knownItems(occurrence_at),
      addNote: async ({ work_item_id, key, body }) => {
        if (!(await scanner.scan("comment", body)).clean) return null;
        const { created } = await store.recordItemMessage({ work_item_id: work_item_id as WorkItemId, marker: key, body });
        return { created };
      },
    };
  }

  /** The project's items open, or closed within KNOWN_CLOSED_DAYS before `occurrence_at`, newest first, at most KNOWN_ITEMS_MAX. */
  private async knownItems(occurrence_at: Timestamp): Promise<{ id: string; title: string }[]> {
    const { store, project } = this.c;
    const since = new Date(Date.parse(occurrence_at) - KNOWN_CLOSED_DAYS * 86_400_000).toISOString() as Timestamp;
    // The store filters no project, so each read takes more than the cap and this keeps the project's.
    const [open, closed] = await Promise.all([
      store.listWorkItemsWhere({ exclude_closed: true, exclude_system: true, limit: KNOWN_ITEMS_READ }),
      store.listWorkItemsWhere({ stage: "CLOSED", updated_since: since, exclude_system: true, limit: KNOWN_ITEMS_READ }),
    ]);
    return [...open, ...closed].filter((i) => i.project === project)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, KNOWN_ITEMS_MAX).map((i) => ({ id: i.id, title: i.title ?? "(untitled)" }));
  }

  private async ask(schedule: Schedule, occurrence_at: Timestamp, i: Parameters<ActionPorts["ask"]>[0]): Promise<AgentAnswer> {
    const { sandbox, runner, scanner } = this.c;
    const cfg = this.c.loaded.config;
    const run = i.run ?? { tools: readOnlyTools(this.c.tools), repo: cfg.repo.path, base_ref: cfg.repo.base_branch, writable_paths: [], tool_grants: [], granted: [] };
    // The status read, on a runner that can expose broker tools; any other runs without it (it refuses a run with a grant).
    const reads = runner.exposes_tools === true ? [FACTORY_READ_TOOL] : [];
    const prompt = reads.length > 0 ? `${SYSTEM_PROMPT} ${STATUS_READS_PROMPT}` : SYSTEM_PROMPT;
    const handle = await sandbox.create({ repo: run.repo, branch: null, base_ref: run.base_ref });
    try {
      const result = await runner.run({
        run_id: `schedule_${schedule.id}_${occurrence_at.replace(/\W/g, "")}` as RunId,
        work_item_id: `schedule:${schedule.id}` as WorkItemId,
        role: "triage", // a read-only role that keeps no session
        sandbox: handle,
        system_prompt: run.granted.length === 0 ? prompt : `${prompt}\n\nThe owner granted this schedule more, and nothing else:\n${run.granted.map((g) => `- ${g}`).join("\n")}`,
        prompt: i.prompt,
        tools: run.tools as ToolSpec[], // ScheduleGrantBroker hands out ToolSpecs; ports.ts names them by shape
        tool_grants: [...reads, ...run.tool_grants],
        lease_token: 0,
        env_allowlist: {},
        deny_paths: cfg.deny_paths,
        writable_paths: [...run.writable_paths],
        ...(run.writable_paths.length > 0 ? { readable_paths: readOnlyCheckout(handle.workdir, cfg.deny_paths) } : {}),
        model_class: "standard",
        timeout_ms: cfg.run_timeout_ms,
        ...(i.output_schema ? { output_schema: i.output_schema as Record<string, unknown> } : {}),
        signal: new AbortController().signal,
      });
      const u = result.usage;
      const tokens = usageTokens({ ...u, cache_read_tokens: u.cache_read_tokens ?? 0, cache_write_tokens: u.cache_write_tokens ?? 0, model: u.model ?? null });
      const raw = (result.output ?? null) === null ? result.transcript : JSON.stringify(result.output);
      const scan = await scanner.scan("run_outcome", raw);
      const text = scan.clean ? raw.slice(0, OUTPUT_CHARS) : `(withheld: the leak scanner flagged the answer: ${scan.findings.map((f) => f.rule).join(", ")})`;
      return { status: result.status, output: scan.clean ? result.output : null, text, tokens, cost_usd: u.cost_usd, ...(result.error ? { error: result.error.slice(0, 500) } : {}) };
    } finally {
      await sandbox.destroy(handle);
    }
  }
}
