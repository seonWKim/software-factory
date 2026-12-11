import { expect } from "vitest";
import type { LocalMergeResult, LocalMergeSpec } from "../../src/shared/local-merge-sandbox.js";
import type { SourceRef, UserId, WorkItem, WorkItemPatch } from "../../src/shared/types.js";
import { LocalSource } from "../../src/impl/source/local-source.js";
import type { AuthDecision, AuthProvider, Principal } from "../../src/shared/auth-provider.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { HealthMonitor } from "../../src/ui/health.js";
import { type UiDeps, respond } from "../../src/ui/server.js";
import { newCsrfToken } from "../../src/ui/settings-api.js";
import { FakeForge } from "./fakes/forge.js";
import { FakeSandbox } from "./fakes/runner.js";
import { FakeSource } from "./fakes/source.js";
import { cleanScanner, config, silent } from "./fakes/config.js";
import { PROJECT_KEY, newStore } from "./store.js";

// Approve and Merge from the dashboard are answered while the request is handled (design 09-dashboard-app,
// 2026-11-15): the owner check, then the controller's own store-only checks (core request-transition), with no
// controller pass and no poll in between. Approve is one conditional write; Merge writes nothing and is answered
// "Merging…". The response carries the item's state, or the refusal in the controller's words. The controller's next
// pass does the rest once: the approval's run, or the Merge's entry into the merge queue (merge_queued), its checks or
// the forge's merge. A refused or failed merge puts the item back at merge_pending.

export const OWNER = "local:owner" as UserId;
export const OTHER = "local:other" as UserId;
export const HOST = "127.0.0.1:4310";
export const TOKEN = newCsrfToken();
export const SPEC_PENDING: WorkItemPatch = { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" };
export const READY: WorkItemPatch = { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" };

/** OWNER holds every action, nobody else does; records each action asked and the item's version at that moment. */
export class Roles implements AuthProvider {
  asked: string[] = [];
  async resolve(): Promise<Principal | null> {
    return null;
  }
  async authorize(p: Principal, action: string): Promise<AuthDecision> {
    this.asked.push(action);
    return p.user_id === OWNER ? { allow: true } : { allow: false, reason: "no_role" };
  }
}

/** A sandbox that merges locally: `clashes` is what the local conflict probe finds; each merge answers merged. */
export class MergingSandbox extends FakeSandbox {
  clashes: string[] = [];
  async localConflicts(): Promise<string[] | null> {
    return this.clashes;
  }
  async mergeLocal(_spec: LocalMergeSpec): Promise<LocalMergeResult> {
    return { merged: true, sha: "localmerge1", already: false, not_updated: [] };
  }
}

export interface Reply {
  seq: number;
  outcome?: string;
  state?: { stage: string; blocked_on: string; blocked_reason: string | null; phase: string; label: string | null };
  refusal?: string | null;
  error?: string;
}

export async function harness() {
  const { store, clock } = await newStore();
  const source = new FakeSource();
  const forge = new FakeForge();
  const sandbox = new MergingSandbox();
  const roles = new Roles();
  const controller = new ControllerRole({
    store, sources: [source, new LocalSource(store)], forge, sandbox, auth: roles, clock, config, log: silent, scanner: cleanScanner,
  });
  const system = { kind: "system" as const, id: "system:test" };
  const itemIn = async (ref: SourceRef, patch: WorkItemPatch, head: string | null = null): Promise<WorkItem> => {
    const { item } = await store.createWorkItem({ source: ref, requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [] }, system);
    const r = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { tier: 2, ...patch } });
    if (!r.ok) throw new Error("setup failed");
    if (head !== null) await store.recordPrHead({ id: item.id, expected_head: null, head_sha: head, manual: null });
    return (await store.getWorkItem(item.id))!;
  };
  /** The page's deps for `actor`: the owner check asks the same auth plugin the controller asks. */
  const page = (actor: UserId): UiDeps => ({
    store, scanner: cleanScanner, clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock),
    commands: { actor, source: "config", token: TOKEN, forge: true, localMerge: true, allowed: (action) => roles.authorize({ user_id: actor }, action) },
  });
  const post = async (it: WorkItem, body: unknown, actor = OWNER): Promise<Reply> => {
    const r = await respond(page(actor), {
      method: "POST", url: `/api/v1/items/${encodeURIComponent(it.id)}/commands`, host: HOST, origin: `http://${HOST}`,
      contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify(body),
    });
    expect(r.status).toBe(202);
    return JSON.parse(r.body) as Reply;
  };
  const state = async (it: WorkItem) => {
    const x = (await store.getWorkItem(it.id))!;
    return { stage: x.stage, blocked_on: x.blocked_on, blocked_reason: x.blocked_reason };
  };
  const reasons = async (it: WorkItem) => (await store.listStateChanges(it.id)).map((c) => c.reason).filter((r) => r !== "intake" && r !== "setup" && r !== "pr_head");
  const runs = async (it: WorkItem) => (await store.listRuns(it.id)).map((r) => ({ kind: r.kind, status: r.status }));
  const posted = async (it: WorkItem) => (await store.listItemMessages(it.id)).filter((m) => m.marker.includes("factory:refused:")).map((m) => m.body);
  const request = (seq: number) => store.getAppCommandRequest(seq);
  return { store, clock, source, forge, sandbox, roles, controller, itemIn, post, state, reasons, runs, posted, request };
}

export const localRef = (n: number): SourceRef => ({ type: "local", id: `local-${n}`, link: `local:local-${n}` });

/** The owner's page deps with `scanner` in place of the clean one. */
export function pageWith(h: Awaited<ReturnType<typeof harness>>, scanner: UiDeps["scanner"]): UiDeps {
  return {
    store: h.store, scanner, clock: h.clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], h.clock),
    commands: { actor: OWNER, source: "config", token: TOKEN, allowed: (action) => h.roles.authorize({ user_id: OWNER }, action) },
  };
}
