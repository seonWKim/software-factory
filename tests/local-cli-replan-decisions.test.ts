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

  it("a re-plan requested while the first plan is unapplied: the plan shown and the list checked agree", async () => {
    const h = await harness();
    const id = (await h.run({ action: "create", title: "t", bodyFile: "b" })).lines[0] as WorkItemId;
    await h.finish([D1]);
    await h.run({ action: "command", command: "revise", id, text: "also name the step" });
    await h.controller.tickCommands();
    await h.controller.tickRuns();
    await h.triage([D1, D2]);
    await h.controller.tickRuns();
    const it = await h.store.getWorkItem(id);
    const n = latestSpec(await h.store.listRuns(id))?.decision_items?.length ?? 0;
    const shown = (await h.store.listRuns(id)).filter((r) => r.kind === "triage").map((r) => `${r.status}/${r.acknowledged_at !== null}`);
    throw new Error(JSON.stringify([shown, (await h.store.listStateChanges(id)).map((c) => c.reason)]));
    expect({ stage: it?.stage, n, shown }).toEqual({ stage: "READY", n: 2, shown: expect.anything() });
    const r = await h.run({ action: "command", command: "approve", id, text: "1: Only warn\n2: lint" });
    expect(r.code).toBe(0);
  });
});
