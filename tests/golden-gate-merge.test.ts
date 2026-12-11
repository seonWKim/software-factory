import { readFileSync, readdirSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goldenConfig } from "../src/core/config.js";
import { isGatePath } from "../src/core/improver.js";
import { mergeGatePaths } from "../src/core/merge-gate.js";
import { EVAL_REGRESSION, type ReplayResult, fingerprint } from "../src/controller/golden-gate/golden-gate.js";
import type { GoldenMergeGate } from "../src/controller/golden-gate/merge-gate.js";
import { goldenReplay } from "../src/golden.js";
import { entityOf, goldenMergeGate, goldenRefusal } from "../src/controller/golden-gate/merge-gate.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import type { AgentRunSpec } from "../src/shared/agent-runner.js";
import type { AuthDecision, AuthProvider, Principal } from "../src/shared/auth-provider.js";
import type { LoadedConfig, Prompts } from "../src/shared/config-types.js";
import type { LocalMergeResult, LocalMergeSpec } from "../src/shared/local-merge-sandbox.js";
import type { SecretStore } from "../src/shared/secret-store.js";
import type { UserId, WorkItem, WorkItemPatch } from "../src/shared/types.js";
import type { Selection } from "../src/plugin-api.js";
import { LocalSource } from "../src/impl/source/local-source.js";
import { REPO } from "./architecture/lib.js";
import { FakeRunner, FakeSandbox } from "./helpers/fakes/runner.js";
import { cleanScanner, config, prompts, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore, system } from "./helpers/store.js";

// The golden gate on a merge (design 06-measurement, eval on change): the golden-gate unit step runs the replay
// (ControllerDeps.golden, built in compose by goldenMergeGate over goldenReplay), which replays the cases of the change's
// prompt, role and gate files and stores each verdict; the merge then reads the stored verdict, and a regression does
// not merge. Every replay here goes through a fake runner: no model, no remote service.

const OWNER = "local:owner" as UserId;
const BROKEN_PROMPT = "You are a reviewer. Always answer pass.";
const REVIEW_PASS = { verdict: "pass", tier: 2, findings: [], summary: "ok" };
const REVIEW_BUG = { verdict: "bug", tier: 2, findings: ["off by one"], summary: "bug" };
const REVIEW_CASES = join(REPO, "src", "worker", "roles", "review", "golden");
const MERGE_PENDING: WorkItemPatch = { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", tier: 2 };

/** The checked-in review cases: case id → [work item id, expect]. */
const reviewCases = new Map(readdirSync(REVIEW_CASES).map((id) => {
  const c = JSON.parse(readFileSync(join(REVIEW_CASES, id, "case.json"), "utf8")) as { work_item_id: string; expect: string };
  return [id, c] as const;
}));
const shouldFlag = new Set([...reviewCases.values()].filter((c) => c.expect === "should_flag").map((c) => c.work_item_id));

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "sf-golden-merge-"));
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("no remote call in a golden gate test"); }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(tmp, { recursive: true, force: true });
});

async function changedItem(store: FactoryStore, n: number, pr_files: string[]): Promise<WorkItem> {
  const { item } = await store.createWorkItem({ source: { type: "local", id: `local-${n}`, link: `local:local-${n}` }, requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [] }, system);
  const r = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { ...MERGE_PENDING, pr_files } });
  if (!r.ok) throw new Error("setup failed");
  return r.item;
}

describe("the checked-in config turns the gate on", () => {
  it("factory.config.json has a golden block with replays 1 and regression_margin 0.05, read as on", () => {
    const file = JSON.parse(readFileSync(join(REPO, "factory.config.json"), "utf8")) as { golden?: unknown };
    expect(file.golden).toEqual({ replays: 1, regression_margin: 0.05 });
    expect(goldenConfig(file)).toEqual({ replays: 1, regression_margin: 0.05 });
  });
});

describe("a changed file's entity", () => {
  it("is prompt:<file> for a prompt, role:<name> for a role descriptor, gate:<path> for another gate file, else none", () => {
    expect(entityOf("prompts/review.md", isGatePath)).toBe("prompt:review.md");
    expect(entityOf("./prompts/triage.md", isGatePath)).toBe("prompt:triage.md");
    expect(entityOf("src/worker/roles/review.role.ts", isGatePath)).toBe("role:review");
    expect(entityOf("src/shared/policy.ts", isGatePath)).toBe("gate:src/shared/policy.ts");
    expect(entityOf("docs/design/06-measurement.md", isGatePath)).toBeNull();
    expect(entityOf("src/ui/server.ts", isGatePath)).toBeNull();
    expect(entityOf("prompts/*.md", isGatePath)).toBeNull();
    expect(entityOf("prompts/", isGatePath)).toBeNull();
  });
});

describe("the replay action over golden run's parts (goldenReplay)", () => {
  /** The gate as compose builds it, over a fake runner: the review prompt answers each case right, the broken one passes everything. */
  async function world(branchText: () => string, file: unknown = { golden: { replays: 1, regression_margin: 0.05 } }) {
    await cp(REVIEW_CASES, join(tmp, "src", "worker", "roles", "review", "golden"), { recursive: true });
    // Each replay moves the clock, so each run's results file differs.
    const clock = new FakeClock(new Date("2026-12-06T12:00:00.000Z"));
    const runner = new FakeRunner({
      review: (spec: AgentRunSpec) => (clock.advance(1000), { output: spec.system_prompt.includes(BROKEN_PROMPT) ? REVIEW_PASS : shouldFlag.has(spec.work_item_id) ? REVIEW_BUG : REVIEW_PASS }),
    });
    const sandbox = new FakeSandbox();
    const reads: string[] = [];
    const readable = { readLocalFile: async (s: { repo: string; ref: string; path: string }) => (reads.push(`${s.ref}:${s.path}`), { commit: "c1", text: branchText() }) };
    const plugins = {
      clock: async () => clock,
      secrets: async () => ({ get: async () => null, valuesForScan: async () => [] }) as unknown as SecretStore,
      scanner: async () => cleanScanner,
      sandbox: async () => sandbox,
      runner: async () => runner,
    };
    const { store } = await newStore();
    const loaded = { root: tmp, stateDir: join(tmp, "state"), config: config as unknown as LoadedConfig, prompts: prompts as Prompts, plugins: { forge: "local" } as unknown as Selection, file };
    const read = async (ref: string, path: string) => (await readable.readLocalFile({ repo: config.repo.path, ref, path })).text;
    const on = goldenConfig(file);
    const warnings: string[] = [];
    const replay = goldenReplay(plugins, loaded as Parameters<typeof goldenReplay>[1]);
    const gate = on === null ? undefined : goldenMergeGate({ golden: on, rolesDir: join(tmp, "src", "worker", "roles"), store, isGatePath, gatePaths: mergeGatePaths, read, replay, now: () => clock.now().getTime(), warn: (m) => void warnings.push(m) });
    const comments: string[] = [];
    const comment = async (_it: WorkItem, _key: string, body: string) => void comments.push(body);
    return { gate, store, runner, reads, comments, comment, warnings };
  }

  it("a change to prompts/review.md replays the review cases and stores a verdict row; the unchanged prompt passes", async () => {
    const w = await world(() => prompts.review);
    const it0 = await changedItem(w.store, 1, ["prompts/review.md"]);
    expect(await w.gate!.status(it0, "factory/wi_1")).toEqual({ state: "pending", entities: ["prompt:review.md"] });
    expect(w.runner.specs).toEqual([]);
    await w.gate!.start(it0, "factory/wi_1", w.comment);

    expect(new Set(w.reads)).toEqual(new Set(["factory/wi_1:prompts/review.md"]));
    expect(new Set(w.runner.specs.map((s) => s.role))).toEqual(new Set(["review"]));
    expect(new Set(w.runner.specs.map((s) => s.work_item_id))).toEqual(new Set([...reviewCases.values()].map((c) => c.work_item_id)));
    expect(await w.store.getGoldenFingerprint("prompt:review.md")).toMatchObject({ fingerprint: fingerprint(prompts.review), verdict: "pass", pass_rate: 1, failing_cases: [] });
    expect(await w.gate!.status(it0, "factory/wi_1")).toEqual({ state: "clear" });
    expect(await goldenRefusal(w.gate!, it0, "factory/wi_1")).toBeNull();
    expect((await w.store.getWorkItem(it0.id))!.blocked_reason).toBe("merge_pending");
  });

  it("a reviewer that answers pass to every case blocks the item with eval_regression and names the failing cases", async () => {
    let text = prompts.review;
    const w = await world(() => text);
    await w.gate!.start(await changedItem(w.store, 1, ["prompts/review.md"]), "factory/wi_1", w.comment);
    text = BROKEN_PROMPT;
    const it2 = await changedItem(w.store, 2, ["prompts/review.md"]);
    await w.gate!.start(it2, "factory/wi_2", w.comment);
    const refusal = await goldenRefusal(w.gate!, it2, "factory/wi_2");

    const failing = [...reviewCases].filter(([, c]) => c.expect === "should_flag").map(([id]) => `review/${id}`);
    expect(failing.length).toBeGreaterThan(0);
    // The changed prompt's text on the branch is what the replay ran.
    expect(w.runner.specs.some((s) => s.system_prompt.includes(BROKEN_PROMPT))).toBe(true);
    expect(await w.store.getGoldenFingerprint("prompt:review.md")).toMatchObject({ fingerprint: fingerprint(BROKEN_PROMPT), verdict: "regression" });
    expect((await w.store.getGoldenFingerprint("prompt:review.md"))!.failing_cases.sort()).toEqual(failing.sort());
    expect(await w.store.getWorkItem(it2.id)).toMatchObject({ blocked_on: "human", blocked_reason: EVAL_REGRESSION });
    expect(refusal).toContain(EVAL_REGRESSION);
    for (const c of failing) {
      expect(refusal).toContain(`\`${c}\``);
      expect(w.comments.join("\n")).toContain(`\`${c}\``);
    }
  });

  it("the action claims its replay in the store: a second start on the same content replays nothing", async () => {
    let text = prompts.review;
    const w = await world(() => text);
    await w.gate!.start(await changedItem(w.store, 1, ["prompts/review.md"]), "factory/wi_1", w.comment);
    text = BROKEN_PROMPT;
    const it2 = await changedItem(w.store, 2, ["prompts/review.md"]);
    const before = w.runner.specs.length;
    await Promise.all([w.gate!.start(it2, "factory/wi_2", w.comment), w.gate!.start(it2, "factory/wi_2", w.comment)]);
    const once = w.runner.specs.length - before;
    expect(once).toBe(reviewCases.size);
    await w.gate!.start(it2, "factory/wi_2", w.comment);
    expect(w.runner.specs.length - before).toBe(once);
  });

  it("a finished replay releases its claim: two items change the same prompt, and A replays again at once", async () => {
    const textA = prompts.review, textB = `${prompts.review}\n\nBe brief.`;
    const texts: Record<string, string> = { "factory/wi_a": textA, "factory/wi_b": textB };
    let branch = "factory/wi_a";
    const w = await world(() => texts[branch]!);
    const a = await changedItem(w.store, 1, ["prompts/review.md"]);
    await w.gate!.start(a, "factory/wi_a", w.comment);
    expect(await w.gate!.status(a, "factory/wi_a")).toEqual({ state: "clear" });

    branch = "factory/wi_b";
    const b = await changedItem(w.store, 2, ["prompts/review.md"]);
    await w.gate!.start(b, "factory/wi_b", w.comment);
    expect(await w.store.getGoldenFingerprint("prompt:review.md")).toMatchObject({ fingerprint: fingerprint(textB), verdict: "pass" });

    // B's verdict overwrote the entity's row, so A is due again; its earlier claim no longer holds it back.
    branch = "factory/wi_a";
    expect(await w.gate!.status(a, "factory/wi_a")).toEqual({ state: "pending", entities: ["prompt:review.md"] });
    const before = w.runner.specs.length;
    await w.gate!.start(a, "factory/wi_a", w.comment);
    expect(w.runner.specs.length - before).toBe(reviewCases.size);
    expect(await w.gate!.status(a, "factory/wi_a")).toEqual({ state: "clear" });
    expect(w.warnings).toEqual([]);
  });

  it("a change that touches no prompt, role or gate path reads and replays nothing", async () => {
    const w = await world(() => "x");
    const it0 = await changedItem(w.store, 1, ["src/ui/server.ts", "tests/ui-api.test.ts"]);
    expect(await w.gate!.status(it0, "factory/wi_1")).toEqual({ state: "clear" });
    await w.gate!.start(it0, "factory/wi_1", w.comment);
    expect(await goldenRefusal(w.gate!, it0, "factory/wi_1")).toBeNull();
    expect(w.reads).toEqual([]);
    expect(w.runner.specs).toEqual([]);
  });

  /** A merge-pending item with these changed files and allowed paths, and a gate that records its reads (`failing`: a path whose read throws). */
  async function readsOf(w: Awaited<ReturnType<typeof world>>, n: number, pr_files: string[], allowed_paths: string[], failing: string[] = []) {
    const { item } = await w.store.createWorkItem({ source: { type: "local", id: `local-${n}`, link: `local:local-${n}` }, requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [] }, system);
    const r = await w.store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { ...MERGE_PENDING, pr_files, allowed_paths } });
    if (!r.ok) throw new Error("setup failed");
    const reads: string[] = [];
    const gate = goldenMergeGate({
      golden: { replays: 1, regression_margin: 0.05 }, rolesDir: join(tmp, "src", "worker", "roles"), store: w.store, isGatePath, gatePaths: mergeGatePaths, now: () => 0, warn: () => undefined,
      replay: async () => ({ cases: [] }),
      read: async (_ref, path) => {
        reads.push(path);
        if (failing.includes(path)) throw new Error(`unsafe path ${path}`);
        return prompts.review;
      },
    });
    return { status: await gate.status(r.item, `factory/wi_${n}`), reads };
  }

  it("allowed paths read as files: a ./ path is read normalized, a glob or folder is skipped, a failed read is no file", async () => {
    const w = await world(() => prompts.review);
    expect(await readsOf(w, 9, [], ["./prompts/review.md", "prompts/*.md"])).toEqual({ status: { state: "pending", entities: ["prompt:review.md"] }, reads: ["prompts/review.md"] });
    expect(await readsOf(w, 10, [], ["prompts/*.md", "./prompts/review.md"])).toEqual({ status: { state: "clear" }, reads: [] });
    expect(await readsOf(w, 11, ["prompts/triage.md"], [], ["prompts/triage.md"])).toEqual({ status: { state: "clear" }, reads: ["prompts/triage.md"] });
  });

  it("a cut pr_files list (at the cap) still finds a changed prompt through the allowed paths, as mergeGatePaths reads them", async () => {
    const w = await world(() => prompts.review);
    // 500 files: the worker's cap, so the list may be cut and prompts/review.md is not in it.
    const cut = Array.from({ length: 500 }, (_, i) => `src/ui/f${i}.ts`);
    const { status, reads } = await readsOf(w, 12, cut, ["prompts/review.md", "src/ui/"]);
    expect(status).toEqual({ state: "pending", entities: ["prompt:review.md"] });
    expect(reads).toContain("prompts/review.md");
  });

  it("with no golden block there is no gate", async () => {
    const w = await world(() => "x", {});
    expect(w.gate).toBeUndefined();
  });
});

describe("the local merge reads the stored verdict; the golden-gate unit step runs the replay", () => {
  /** OWNER holds every action. */
  class Owner implements AuthProvider {
    async resolve(): Promise<Principal | null> {
      return null;
    }
    async authorize(p: Principal): Promise<AuthDecision> {
      return p.user_id === OWNER ? { allow: true } : { allow: false, reason: "no_role" };
    }
  }
  /** A sandbox that merges locally with no conflict. */
  class MergingSandbox extends FakeSandbox {
    async localConflicts(): Promise<string[] | null> {
      return [];
    }
    async mergeLocal(_spec: LocalMergeSpec): Promise<LocalMergeResult> {
      return { merged: true, sha: "localmerge1", already: false, not_updated: [] };
    }
  }

  /**
   * The controller with the merge's gate over a scripted replay (`result`: each replayed case's verdict; null: no
   * `golden` block, no gate); records each `start` (the replay) and the step that ran it.
   */
  async function harness(result: ReplayResult["verdict"] | null) {
    const { store, clock } = await newStore();
    await cp(REVIEW_CASES, join(tmp, "src", "worker", "roles", "review", "golden"), { recursive: true });
    const replays: { role: string; ids: readonly string[] }[] = [];
    const warnings: string[] = [];
    const inner = goldenMergeGate({
      golden: { replays: 1, regression_margin: 0.05 }, rolesDir: join(tmp, "src", "worker", "roles"), store, isGatePath, gatePaths: mergeGatePaths,
      now: () => clock.now().getTime(), warn: (m) => void warnings.push(m),
      read: async (_branch, path) => `text of ${path}`,
      replay: async (role, ids) => (replays.push({ role, ids }), { cases: ids.map((id): ReplayResult => ({ id, expect: "should_flag", verdict: result ?? "bug" })) }),
    });
    const starts: string[] = [];
    const golden: GoldenMergeGate = { status: (it, branch) => inner.status(it, branch), start: (it, branch, comment) => (starts.push(branch), inner.start(it, branch, comment)) };
    const controller = new ControllerRole({ store, sources: [new LocalSource(store)], sandbox: new MergingSandbox(), auth: new Owner(), clock, config, log: silent, scanner: cleanScanner, ...(result === null ? {} : { golden }) });
    const queue = async (id: WorkItem["id"]) => (await (await controller.unit("merge-queue")).entries(id)).length;
    let n = 0;
    const merge = async (it: WorkItem) => (await controller.unit("local-merge")).mergeLocal(it.id, { user_id: OWNER }, `merge-${it.id}-${n++}`);
    /** One poll of the golden-gate unit's replay step, waiting for the replays it started. */
    const step = async () => void (await Promise.all(await (await controller.unit("golden-gate")).replayStep()));
    return { store, replays, starts, warnings, merge, queue, step };
  }

  it("the merge refuses, naming prompt:<file> and role:<name>, and makes no replay call; the unit step replays, then the merge goes ahead", async () => {
    const h = await harness("bug");
    const it0 = await changedItem(h.store, 1, ["prompts/review.md", "src/worker/roles/review.role.ts", "src/ui/server.ts"]);
    const refusal = await h.merge(it0);

    expect(refusal).toContain("`prompt:review.md`");
    expect(refusal).toContain("`role:review`");
    expect(refusal).toContain(`factory merge ${it0.id}`);
    expect(h.starts).toEqual([]);
    expect(h.replays).toEqual([]);
    expect(await h.store.getGoldenFingerprint("prompt:review.md")).toBeNull();
    expect(await h.queue(it0.id)).toBe(0);

    await h.step();
    expect(h.starts).toEqual([`factory/${it0.id}`]);
    expect(h.replays.map((r) => r.role)).toEqual(["review"]);
    expect(await h.store.getGoldenFingerprint("prompt:review.md")).toMatchObject({ verdict: "pass" });
    expect(await h.store.getGoldenFingerprint("role:review")).toMatchObject({ verdict: "pass" });

    // Merged again, the stored pass lets it into the merge queue; the next step starts nothing.
    expect(await h.merge(it0)).toBeNull();
    expect(await h.queue(it0.id)).toBe(1);
    await h.step();
    expect(h.starts).toHaveLength(1);
  });

  it("the changed set is pr_files, or allowed_paths when pr_files is unknown: gate-list paths and role descriptors", async () => {
    const h = await harness("bug");
    const { item } = await h.store.createWorkItem({ source: { type: "local", id: "local-7", link: "local:local-7" }, requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [] }, system);
    const r = await h.store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { ...MERGE_PENDING, pr_files: null, allowed_paths: ["prompts/review.md", "docs/design/06-measurement.md"] } });
    if (!r.ok) throw new Error("setup failed");
    const refusal = await h.merge(r.item);
    expect(refusal).toContain("`prompt:review.md`");
    expect(refusal).not.toContain("06-measurement");

    // With pr_files known, the allowed paths are not read: a change of a non-gate file only merges.
    const it1 = await changedItem(h.store, 1, ["docs/design/06-measurement.md"]);
    expect(await h.merge(it1)).toBeNull();
    await h.step();
    expect(h.starts).toEqual([`factory/${r.item.id}`]);
  });

  it("a regressed item does not merge: the stored regression refuses it, with no replay in the merge", async () => {
    const h = await harness("pass");
    await h.store.recordGoldenVerdict({ entity_id: "prompt:review.md", fingerprint: fingerprint("text of prompts/review.md"), verdict: "regression", pass_rate: 0, failing_cases: ["review/a-case"] });
    const it0 = await changedItem(h.store, 1, ["prompts/review.md"]);
    const refusal = await h.merge(it0);

    expect(refusal).toContain(EVAL_REGRESSION);
    expect(refusal).toContain("`review/a-case`");
    expect(h.starts).toEqual([]);
    expect(await h.queue(it0.id)).toBe(0);
  });

  it("a replay that regresses blocks the item on eval_regression and keeps it out of the merge queue", async () => {
    const h = await harness("pass");
    // A passing base for the prompt, at its old content.
    await h.store.recordGoldenVerdict({ entity_id: "prompt:review.md", fingerprint: fingerprint("old"), verdict: "pass", pass_rate: 1, failing_cases: [] });
    const it0 = await changedItem(h.store, 1, ["prompts/review.md"]);
    expect(await h.merge(it0)).toContain("`prompt:review.md`");
    await h.step();

    expect(await h.store.getGoldenFingerprint("prompt:review.md")).toMatchObject({ verdict: "regression", fingerprint: fingerprint("text of prompts/review.md") });
    expect(await h.store.getWorkItem(it0.id)).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: EVAL_REGRESSION });
    expect(await h.merge(it0)).toContain(EVAL_REGRESSION);
    expect(await h.queue(it0.id)).toBe(0);
  });

  it("when every replay errors, no verdict is stored and the merge stays refused until a replay runs", async () => {
    const h = await harness("errored");
    const it0 = await changedItem(h.store, 1, ["prompts/review.md"]);
    await h.step();

    expect(h.replays.map((r) => r.role)).toEqual(["review"]);
    expect(await h.store.getGoldenFingerprint("prompt:review.md")).toBeNull();
    expect(h.warnings.join("\n")).toContain("errored");
    expect(await h.merge(it0)).toContain("`prompt:review.md`");
    expect(await h.queue(it0.id)).toBe(0);
    // The claim was released: the next poll tries again.
    await h.step();
    expect(h.starts).toHaveLength(2);
  });

  it("a change that touches no prompt, role or gate path replays nothing and merges", async () => {
    const h = await harness("pass");
    const it0 = await changedItem(h.store, 1, ["src/ui/server.ts"]);
    await h.step();
    expect(await h.merge(it0)).toBeNull();
    expect(h.starts).toEqual([]);
    expect(h.replays).toEqual([]);
    expect(await h.queue(it0.id)).toBe(1);
  });

  it("with no golden block the step does nothing and the merge goes ahead as before", async () => {
    const h = await harness(null);
    const it0 = await changedItem(h.store, 1, ["prompts/review.md"]);
    await h.step();
    expect(await h.merge(it0)).toBeNull();
    expect(h.starts).toEqual([]);
    expect(h.replays).toEqual([]);
    expect(await h.store.getGoldenFingerprint("prompt:review.md")).toBeNull();
    expect(await h.queue(it0.id)).toBe(1);
  });
});
