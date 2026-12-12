import { describe, expect, it } from "vitest";
import { DEFAULT_COORDINATION } from "../src/core/coordination.js";
import { Sessions } from "../src/core/session.js";
import { SIZE_CAP_APPROVED } from "../src/shared/size-caps.js";
import type { SplitLimits } from "../src/shared/split-rule.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { FakeAuth, FakeIssues, FakeSandbox, FakeSessionPassports, MemorySessionFiles } from "./helpers/fakes/runner.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { alice, cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { issue, newStore, system } from "./helpers/store.js";
import { join } from "node:path";
import { DECLARATIONS } from "../src/api/index.js";
import { FileSessionFiles } from "../src/session-cmd.js";
import { SESSION_ABANDONED } from "../src/shared/policy.js";
import type { UserId, WorkItemId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { type ServerDeps, respond } from "../src/ui/server.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { claimNext } from "./helpers/bus-claim.js";
import { STRICT, W1, harness } from "./helpers/harness.js";
import { tempDir } from "./helpers/temp-dir.js";

// `session finish`'s size gate reads the item's size caps (src/core/size-cap.ts): the one-time cap of its latest size_cap_approved record when it has one,
// else the project settings (max_diff_lines 1500 in the test config).

/** An open session on a RUNNING item whose approval stored a size_cap_approved record with `cap` as its one-time cap, when given. */
async function openSession(cap: SplitLimits | null) {
  const { store } = await newStore(new FakeClock());
  const sandbox = new FakeSandbox();
  sandbox.changedFiles = ["src/a/x.ts"];
  const sessions = new Sessions({
    store, sandbox, broker: new FakeBroker(), scanner: cleanScanner, auth: new FakeAuth(), clock: new FakeClock(),
    config: { ...config, repo: { ...config.repo, install_command: ["sh", "-c", "exit 0"] }, coordination: DEFAULT_COORDINATION }, log: silent, files: new MemorySessionFiles(), issues: new FakeIssues({}),
    toolEnv: {}, owner: "session:host:1", passports: new FakeSessionPassports(),
  });
  const { item } = await store.createWorkItem({ ...issue(1), title: "Item 1" }, system);
  const record = cap && { actor: "local:me", sizes: { lines: 1, files: 1 }, project_cap: { max_diff_lines: 1500, max_diff_files: 40 }, one_time_cap: cap, note: "why" };
  const detail = record ? { detail: { [SIZE_CAP_APPROVED]: JSON.stringify(record) } } : {};
  const r = await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "seed", patch: { stage: "RUNNING", allowed_paths: ["src/a/"], tier: 2, done_criteria: ["x"] }, ...detail });
  if (!r.ok) throw new Error(r.reason);
  expect((await sessions.start({ target: item.id, person: alice })).ok).toBe(true);
  sandbox.numstat = "1501\t0\tsrc/a/x.ts\0"; // one line over the project's max_diff_lines
  return sessions;
}

describe("session finish: the item's size caps", () => {
  it("without a one-time cap: the project's max_diff_lines refuses the finish", async () => {
    const r = await (await openSession(null)).finish({});
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("size: the diff changes 1501 lines (limit max_diff_lines = 1500)");
  });

  it("with a one-time cap: the item's cap is the limit", async () => {
    const r = await (await openSession({ max_diff_lines: 3000, max_diff_files: 60 })).finish({});
    expect(r.lines.join("\n")).not.toContain("size:");
  });
});

// A session hold is a stored claim decision (design 05-interactive-sessions, 2026-12-11): held, holder_kind session,
// naming the session's item; hold_policy never applies; it holds back no other run; it goes when the session ends.
describe("a run an open session holds", () => {
  const ALL = ["triage", "implement", "review", "update", "resolve", "interactive"] as const;
  async function held(coordination = STRICT) {
    const h = await harness({ coordination });
    const it0 = await h.running(1, ["src/a/"]);
    expect((await h.start(it0.id)).ok).toBe(true);
    const it2 = await h.running(2, ["src/a/y.ts", "src/c/"]);
    await h.enqueue(it2, "implement", "i2");
    const claim = () => claimNext(h.store, h.clock, W1, ALL, { coordination });
    const decision = async (id: WorkItemId) => (await h.store.listClaimDecisions(id)).at(-1) ?? null;
    return { ...h, it0, it2, claim, decision };
  }

  it("stores a held decision with holder_kind session naming the session's item", async () => {
    const h = await held();
    expect(await h.claim()).toBeNull();
    expect(await h.decision(h.it2.id)).toMatchObject({ decision: "held", holder_kind: "session", holder_work_item_id: h.it0.id, holder_ref: "#1" });
  });

  it("hold_policy never times it out or allows the overlap: it stays held until the session ends", async () => {
    for (const hold_policy of [{ mode: "run" }, { mode: "run_after_minutes", minutes: 1 }] as const) {
      const h = await held({ ...STRICT, hold_policy });
      expect(await h.claim()).toBeNull();
      h.clock.advance(60 * 60_000);
      expect(await h.claim()).toBeNull();
      expect((await h.decision(h.it2.id))?.decision).toBe("held");
    }
  });

  it("holds back no other queued run that overlaps it", async () => {
    const h = await held();
    expect(await h.claim()).toBeNull();
    const it3 = await h.running(3, ["src/c/"]); // overlaps it2 only, not the session
    await h.enqueue(it3, "implement", "i3");
    expect((await h.claim())?.work_item_id).toBe(it3.id);
  });

  it("when the session ends, the next claim deletes its decision and takes the run", async () => {
    const h = await held();
    expect(await h.claim()).toBeNull();
    await h.sessions.abandon({ id: h.it0.id });
    expect((await h.claim())?.work_item_id).toBe(h.it2.id);
    expect(await h.decision(h.it2.id)).toBeNull();
  });

  it("with no open session, a claim writes no claim decision", async () => {
    const h = await harness();
    const it2 = await h.running(2, ["src/a/"]);
    await h.enqueue(it2, "implement", "i2");
    expect((await claimNext(h.store, h.clock, W1, ALL, { coordination: STRICT }))?.work_item_id).toBe(it2.id);
    expect(await h.store.listClaimDecisions(it2.id)).toEqual([]);
  });
});

// session.release (Release, permission owner): ends the open session through abandonSession, as `session abandon`.
describe("the session.release capability", () => {
  async function release(owner: boolean) {
    const h = await harness();
    const it0 = await h.running(1, ["src/a/"]);
    const r = await h.start(it0.id);
    const dir = tempDir("sf-release-");
    await new FileSessionFiles(join(dir, "sessions")).write(r.file!); // this machine's session file, under the state folder
    await h.store.claimOwner("local:owner" as UserId);
    const pauses: UiPauses = {
      principal: async () => (owner ? "local:owner" : "local:other") as UserId,
      authorize: async () => (owner ? { allow: true } : { allow: false, reason: "Only the owner." }), csrfToken: newCsrfToken(), log: silent,
    };
    const d = { store: h.store, scanner: cleanScanner, clock: h.clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], h.clock), pauses, migrate: { stateDir: dir } } as unknown as ServerDeps;
    const res = await respond(d, {
      method: "POST", url: "/api/v1/sessions/release", host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", contentType: "application/json", csrfToken: pauses.csrfToken,
      body: JSON.stringify({ work_item_id: it0.id }),
    });
    return { status: res.status, run: (await h.runs(it0.id, "interactive"))[0]! };
  }

  it("is declared once as POST, permission owner, and the owner's call abandons the session", async () => {
    expect(DECLARATIONS.filter((c) => c.id === "session.release")).toMatchObject([{ method: "POST", permission: "owner", path: "/api/v1/sessions/release" }]);
    const { status, run } = await release(true);
    expect(status).toBe(200);
    expect(run.outcome).toMatchObject({ status: "failed", error_code: SESSION_ABANDONED });
  });

  it("refuses anyone but the owner and leaves the session open", async () => {
    const { status, run } = await release(false);
    expect(status).toBe(403);
    expect(run.status).toBe("running");
  });
});
