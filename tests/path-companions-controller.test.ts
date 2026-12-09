import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { LiveSettings, baseFromConfig } from "../src/core/settings.js";
import type { RunOutcome, WorkItem } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, issueRef, silent } from "./helpers/fakes/config.js";
import { claimNext } from "./helpers/bus-claim.js";
import { newStore, w1 } from "./helpers/store.js";
import { SCHEMA, answer } from "./helpers/classifier.js";

// Path companions (design 04-triage.md, issue #224): a change to one path also needs others. The controller
// adds them to a triage answer's allowed_paths before the answer is checked.

describe("the controller's triage branch", () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function setup(over: Partial<FactoryConfig> = {}) {
    const cfg: FactoryConfig = { ...config, path_companions: SCHEMA, ...over };
    const clock = new FakeClock();
    const { store } = await newStore(clock);
    const source = new FakeSource();
    const settings = new LiveSettings({ config: cfg, base: baseFromConfig(cfg), source: store });
    const controller = new ControllerRole({ store, source, auth: new FakeAuth(), clock, config: cfg, log: silent, scanner: cleanScanner, settings });
    const intake = async (n: number): Promise<WorkItem> => {
      source.queue.push({ kind: "item_requested", source: issueRef(n), requester: alice, title: "Change", body: "do it" });
      await controller.tickIntake();
      return (await store.getWorkItemBySource("github_issue", issueRef(n).id))!;
    };
    const triage = async (spec: unknown) => {
      clock.advance(DAY);
      const run = await claimNext(store, clock, w1, ["triage"]);
      const outcome: RunOutcome = { status: "succeeded", summary: "s", data: { spec } };
      await store.completeRun(run!.id, run!.lease!.token, outcome);
      await controller.tickRuns();
    };
    const specBody = () => source.comments.find((c) => c.marker.startsWith("<!-- factory:spec:"))?.body ?? "";
    const get = async (it: WorkItem) => (await store.getWorkItem(it.id))!;
    return { intake, triage, specBody, get, store, source, controller };
  }

  it("accepts a companion listed only in files_to_change, stores the added paths and names each in the spec", async () => {
    const f = await setup();
    const it0 = await f.intake(1);
    await f.triage(answer({
      tier: 3,
      allowed_paths: ["src/impl/store/sqlite/schema.ts"],
      files_to_change: ["src/impl/store/sqlite/schema.ts", "src/impl/store/sql/sql-factory-store.ts"],
    }));
    const it1 = await f.get(it0);
    expect(it1).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
    expect(it1.allowed_paths.slice(0, 3)).toEqual(["src/impl/store/sqlite/schema.ts", "src/impl/store/sql/sql-factory-store.ts", "tests/store-contract.test.ts"]);
    // A built-in rule's path is stored and named in the spec the same way.
    expect(it1.allowed_paths).toContain("tests/schema.test.ts");
    const body = f.specBody();
    expect(body).toContain("- `src/impl/store/sql/sql-factory-store.ts`: added because the spec names `src/impl/store/sqlite/schema.ts`");
    expect(body).toContain("- `tests/store-contract.test.ts`: added because the spec names `src/impl/store/sqlite/schema.ts`");
    expect(body).toContain("- `tests/schema.test.ts`: added because the spec names `src/impl/store/sqlite/schema.ts`");
  });

  it("passes the project's floors, so a rule's path under a floor is refused", async () => {
    const f = await setup({ settings: { ...config.settings, defaults: { ...config.settings.defaults, floors: [{ prefix: "tests/hotspots", tier: 4 }] } } });
    const it0 = await f.intake(4);
    await f.triage(answer({ tier: 3, allowed_paths: ["src/core/hotspots.ts", "src/shared/policy.ts"], files_to_change: ["src/core/hotspots.ts", "src/shared/policy.ts"] }));
    const it1 = await f.get(it0);
    expect(it1.allowed_paths).not.toContain("tests/hotspots.test.ts");
    expect(it1.allowed_paths).toContain("tests/policy.test.ts");
    expect(it1.tier).toBe(3);
    expect(f.specBody()).not.toContain("`tests/hotspots.test.ts`");
  });

  it("an added path under a floor raises the tier", async () => {
    // The test config's floor: src/impl/broker/ is tier 4.
    const f = await setup({ path_companions: [{ when: "docs/a.md", also: ["src/impl/broker/"] }] });
    const it0 = await f.intake(2);
    await f.triage(answer({ tier: 3, allowed_paths: ["docs/a.md"], files_to_change: ["docs/a.md"] }));
    expect((await f.get(it0)).tier).toBe(4);
    expect(f.specBody()).toContain("Tier raised from 3 to 4 because a path is under a floor");
  });

  it("a /revise reruns triage, and the revised spec gets the companion paths and the reason note too", async () => {
    const f = await setup({ path_companions: [{ when: "src/store.ts", also: ["src/store/"], reason: "the store is at its line budget" }] });
    const it0 = await f.intake(5);
    await f.triage(answer({ tier: 3, allowed_paths: ["src/a.ts"], files_to_change: ["src/a.ts"] }));
    expect((await f.get(it0)).allowed_paths).not.toContain("src/store/");
    f.source.queue.push({ kind: "revise_requested", source: issueRef(5), comment_id: "7001", requester: alice, feedback: "put it in the store" });
    await f.controller.tickIntake();
    expect(await f.get(it0)).toMatchObject({ stage: "NEW", revision_count: 1 });
    await f.triage(answer({ tier: 3, allowed_paths: ["src/store.ts"], files_to_change: ["src/store.ts"] }));
    const it1 = await f.get(it0);
    expect(it1).toMatchObject({ stage: "READY", blocked_reason: "spec_pending" });
    expect(it1.allowed_paths).toContain("src/store/");
    const revised = f.source.comments.filter((c) => c.marker.startsWith("<!-- factory:spec:")).at(-1)!.body;
    expect(revised).toContain("### Applied defaults");
    expect(revised).toContain("- Added by companion rule: the store is at its line budget");
    expect(revised).toContain("- `src/store/`: added because the spec names `src/store.ts`");
  });

  it("a split spec keeps its phases' allowed_paths; the phase approved by its parent gets the spec line", async () => {
    const f = await setup({ phases_auto_approve: true });
    const phase = (n: number) => ({ title: `Part ${n}`, problem: "p", done_criteria: ["d"], allowed_paths: ["src/impl/store/sqlite/schema.ts"] });
    const parent = await f.intake(3);
    await f.triage(answer({
      estimated_lines: 2600,
      estimated_files: 30,
      allowed_paths: ["src/impl/store/sqlite/schema.ts"],
      files_to_change: ["src/impl/store/sqlite/schema.ts"],
      phases: [phase(1), phase(2)],
    }));
    expect((await f.get(parent)).allowed_paths.slice(0, 3)).toEqual(["src/impl/store/sqlite/schema.ts", "src/impl/store/sql/sql-factory-store.ts", "tests/store-contract.test.ts"]);
    expect(f.specBody()).toContain("#### Phase 1 of 2: Part 1\np\n\nDone when:\n- d\n\nAllowed to change:\n- `src/impl/store/sqlite/schema.ts`\n");
    f.source.queue.push({ kind: "spec_approved", source: issueRef(3), comment_id: "9001", approver: alice });
    await f.controller.tickIntake();
    const p1 = (await f.store.getWorkItemBySource("github_issue", f.source.subIssues[0]!.ref.id))!;

    await f.triage(answer({ allowed_paths: ["docs/design.md"], files_to_change: ["docs/design.md"] }));
    const it1 = await f.get(p1);
    expect(it1).toMatchObject({ stage: "RUNNING" });
    expect(it1.allowed_paths).toEqual(["docs/design.md", "docs/design/"]);
    const spec = f.source.comments.filter((c) => c.source.id === f.source.subIssues[0]!.ref.id && c.marker.startsWith("<!-- factory:spec:")).at(-1)!;
    expect(spec.body).toContain("`phases_auto_approve`");
    expect(spec.body).toContain("- `docs/design/`: added because the spec names `docs/design.md`");
  });
});
