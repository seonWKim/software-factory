// Needs you's system actions (design §9 Status page, issue #311): a pending migration, a GitHub token expiring
// within 3 days, a claim or worker pause, and a revision mismatch, each with its command, in
// /api/v1/overview's `system_actions` and counted in `needs_you`. The poll asks GitHub nothing.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaimDecision, Timestamp } from "../src/shared/types.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { issue, system } from "./helpers/store.js";
import { codes, setup } from "./helpers/system-actions.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("system actions: claim and worker pauses", () => {
  it("a claim pause in effect is listed by its plain name, its pause and end time, Needs you's Resume now first and its CLI command after", async () => {
    const { overview, store, clock } = await setup();
    const until = new Date(clock.now().getTime() + 3_600_000).toISOString() as Timestamp;
    await store.pauseClaims(until, "rate_limit");
    const o = await overview();
    const command = "Resume now in Needs you on Tasks, or factory resume rate_limit";
    expect(o.system_actions).toContainEqual({ code: "claim_pause", text: "Usage or rate limit", command, until, pause: "rate_limit" });
    expect(command.indexOf("Resume now")).toBeLessThan(command.indexOf("factory resume"));
    expect(o.needs_you).toBe(1);
  });

  it("model_stall's row is named \"Model not answering\" and until is its next probe; no text names the Status page", async () => {
    const { overview, store, clock } = await setup();
    const probe = new Date(clock.now().getTime() + 60_000).toISOString() as Timestamp;
    await store.pauseClaims(probe, "model_stall");
    const row = (await overview()).system_actions.find((a) => a.code === "claim_pause")!;
    expect(row).toMatchObject({ text: "Model not answering", pause: "model_stall", until: probe });
    expect(row.text).not.toMatch(/model_stall|Claim pause|\d{4}-\d{2}-\d{2}T/);
    expect(row.command).toContain("factory resume model_stall");
    expect(row.command).not.toContain("Status page");
  });

  // Bug: the missing model credential shows twice (its own row and a claim_pause row whose Resume now cannot end
  // it), or its row does not say how to fix it, or its text names a command the dashboard bans.
  it("a missing model credential is one row with the fix in its title, no command in it, and no Resume now; it goes once the pause ends", async () => {
    const { overview, store } = await setup();
    await store.pauseClaims("9999-12-31T23:59:59.999Z" as Timestamp, "model_credential");
    const o = await overview();
    expect(o.system_actions).toEqual([{ code: "model_credential", text: "Add a model credential", command: "Add model credential, or npm run setup", until: null }]);
    expect(o.system_actions[0]!.text).not.toMatch(/npm|`|run /);
    expect(o.needs_you).toBe(1);
    await store.endClaimPause("model_credential");
    expect(codes(await overview())).toEqual([]);
  });

  it("the owner pause (`factory stop`, the all-workers row) is a pause row with Resume now and `factory resume owner`, not a worker pause row", async () => {
    const { overview, store } = await setup();
    await store.pauseWorkers({ all: true }, "local:me");
    expect((await overview()).system_actions).toEqual([
      { code: "claim_pause", text: "Agents stopped", command: "Resume now in Needs you on Tasks, or factory resume owner", until: null, pause: "owner" },
    ]);
    await store.resumeWorkers();
    expect(codes(await overview())).toEqual([]);
  });

  it("a per-worker pause is listed with `factory workers resume`, until it is resumed", async () => {
    const { overview, store, clock } = await setup();
    const { item } = await store.createWorkItem(issue(6), system);
    const cur = (await store.getWorkItem(item.id))!;
    const t = await store.transition({ id: item.id, expected_version: cur.version, patch: { stage: "RUNNING" }, actor: system, reason: "x", enqueue: { kind: "implement", idempotency_key: "i" } });
    if (!t.ok) throw new Error(t.reason);
    await claimRequested(store, clock, t.enqueued!, "host:1:0");
    expect((await store.pauseWorkers({ count: 1 }, "local:me")).paused).toEqual(["host:1:0"]);
    expect((await overview()).system_actions).toEqual([
      { code: "worker_pause", text: "1 worker pause in effect (factory workers pause)", command: "factory workers resume", until: null },
    ]);
    await store.resumeWorkers();
    expect(codes(await overview())).toEqual([]);
  });
});

describe("system actions: claim deadlock", () => {
  it("is not listed: the run goes on and the item shows the sentence", async () => {
    const { overview, store, decisions, clock } = await setup();
    const { item } = await store.createWorkItem({ ...issue(5), title: "Overlapping" }, system);
    const cur = (await store.getWorkItem(item.id))!;
    const t = await store.transition({ id: item.id, expected_version: cur.version, patch: { stage: "RUNNING" }, actor: system, reason: "x", enqueue: { kind: "implement", idempotency_key: "i" } });
    if (!t.ok) throw new Error(t.reason);
    const run = (await claimRequested(store, clock, t.enqueued!, "host:1:0"))!;
    decisions.set(item.id, [{
      run_id: run.id, work_item_id: item.id, decision: "deadlock", holder_work_item_id: null, holder_ref: "#92", holder_kind: "waiting",
      shared: [], cost: 4, threshold: 2.5, fallback: false, approved_by: null, at: clock.now().toISOString(),
    } as unknown as ClaimDecision]);
    const o = await overview();
    expect(o.system_actions).toEqual([]);
    expect(o.needs_you).toBe(0);
  });
});
