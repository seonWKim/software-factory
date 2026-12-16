import { describe, expect, it } from "vitest";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { type CliAction, type LocalCliDeps, runLocalCli } from "../src/core/local-cli.js";
import type { UserId, WorkItemId } from "../src/shared/types.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { LocalSource } from "../src/impl/source/local-source.js";
import { cleanScanner, config, silent, triageSpec } from "./helpers/fakes/config.js";
import { claimNext } from "./helpers/bus-claim.js";
import { PROJECT_KEY, newStore, w1 } from "./helpers/store.js";
import { latestSpec } from "../src/shared/commands.js";
import { storedAnswers } from "../src/shared/command-notes.js";
import { answers } from "./helpers/local-cli.js";
import { REGISTRY } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { waitingSpec } from "../src/ui/commands.js";
import { Withholder } from "../src/ui/withhold.js";
import type { ServerDeps } from "../src/ui/server.js";

const ME = "local:me@example.com" as UserId;
const D1 = { question: "Fail the job, or only warn?", reason: "r", options: ["Fail the job", "Only warn"], default: "Fail the job", owner_only: false };
const D2 = { question: "Name the step?", reason: "r", options: [], default: "scope", owner_only: false };

async function harness() {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const controller = new ControllerRole({
    store, sources: [new LocalSource(store)], auth: new OwnerAuth(store), clock, config, log: silent, scanner: cleanScanner,
    repeated_failure_rule: false,
  });
  let n = 0;
  const d: LocalCliDeps = { store, identity: { user: ME, from: "git user.email" }, project: async () => PROJECT_KEY, read: async () => "b", newId: () => `id${++n}`, answers };
  const run = (a: CliAction) => runLocalCli(d, a);
  const triage = async (decisions: unknown[]) => {
    const r = (await claimNext(store, clock, w1, ["triage"]))!;
    await store.completeRun(r.id, r.lease!.token, { status: "succeeded", summary: "s", data: { spec: { ...triageSpec, decisions } } });
    clock.advance(1000);
    await controller.tickRuns();
  };
  /** A triage run finished with `decisions` but not yet applied. */
  const finish = async (decisions: unknown[]) => {
    const r = (await claimNext(store, clock, w1, ["triage"]))!;
    await store.completeRun(r.id, r.lease!.token, { status: "succeeded", summary: "s", data: { spec: { ...triageSpec, decisions } } });
    clock.advance(1000);
  };
  return { store, controller, run, triage, finish };
}

describe("a re-plan that adds a decision (CLI and item API)", () => {
  it("stores `/approve` with `1:` and `2:` after the plan gained a second decision, and both lists agree", async () => {
    const h = await harness();
    const id = (await h.run({ action: "create", title: "t", bodyFile: "b" })).lines[0] as WorkItemId;
    await h.triage([D1]);
    expect((await h.run({ action: "command", command: "revise", id, text: "also name the step" })).code).toBe(0);
    await h.controller.tickCommands();
    await h.triage([D1, D2]);
    expect(await h.store.getWorkItem(id)).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
    expect(latestSpec(await h.store.listRuns(id))?.decision_items).toHaveLength(2);
    const r = await h.run({ action: "command", command: "approve", id, text: "1: Only warn\n2: lint" });
    expect(r.code).toBe(0);
    await h.controller.tickCommands();
    const approval = (await h.store.listStateChanges(id)).find((c) => c.reason === "spec_approved");
    expect(storedAnswers(approval?.detail ?? null).map((a) => a.answer)).toEqual(["Only warn", "lint"]);
  });

  it("a later triage run the controller ignored does not replace the plan the comment shows", async () => {
    const h = await harness();
    const id = (await h.run({ action: "create", title: "t", bodyFile: "b" })).lines[0] as WorkItemId;
    await h.triage([D1, D2]);
    expect(await h.store.getWorkItem(id)).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
    // A second triage run (a re-plan that raced the first) finishes with one decision, after the item left NEW.
    await h.store.enqueueRun({ work_item_id: id, kind: "triage", idempotency_key: `${id}:triage:late` });
    await h.triage([D1]);
    expect(await h.store.getWorkItem(id)).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
    const runs = await h.store.listRuns(id);
    const changes = await h.store.listStateChanges(id);
    expect(latestSpec(runs, changes)?.decision_items).toHaveLength(2);
    const r = await h.run({ action: "command", command: "approve", id, text: "1: Only warn\n2: lint" });
    expect(r.code).toBe(0);
    await h.controller.tickCommands();
    const approval = (await h.store.listStateChanges(id)).find((c) => c.reason === "spec_approved");
    expect(storedAnswers(approval?.detail ?? null).map((a) => a.answer)).toEqual(["Only warn", "lint"]);
  });

  it("the item page's plan and `task show`'s spec list exactly the decisions `/approve` checks", async () => {
    const h = await harness();
    const id = (await h.run({ action: "create", title: "t", bodyFile: "b" })).lines[0] as WorkItemId;
    await h.triage([D1, D2]);
    await h.store.enqueueRun({ work_item_id: id, kind: "triage", idempotency_key: `${id}:triage:late` });
    await h.triage([D1]); // finishes after the plan was commented: ignored
    const runs = await h.store.listRuns(id), changes = await h.store.listStateChanges(id), item = (await h.store.getWorkItem(id))!;
    const stored = latestSpec(runs, changes)?.decision_items?.map((d) => d.text);
    expect(stored).toEqual([D1.question, D2.question]);
    const page = await callCapability(REGISTRY, { clock: new FakeClock(), store: h.store, scanner: cleanScanner } as unknown as ServerDeps, "items.plan", { id }, new Withholder(cleanScanner));
    expect((page.value as { decisions: { question: string }[] }).decisions.map((d) => d.question)).toEqual(stored);
    const show = await waitingSpec(item, runs, async (v) => v, changes);
    expect(show?.decisions.map((d) => d.question)).toEqual(stored);
  });
});
