import { describe, expect, it } from "vitest";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { saveProjectLabel } from "../src/core/project-labels.js";
import { type FactoryConfig } from "../src/shared/config-types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { HealthMonitor } from "../src/ui/health.js";
import { readApi } from "../src/ui/read-routes.js";
import type { UiDeps } from "../src/ui/deps.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { alice, cleanScanner, config, issueRef, recordingLog, triageSpec } from "./helpers/fakes/config.js";
import { claimNext } from "./helpers/bus-claim.js";
import { issue, system, w1 } from "./helpers/store.js";
import { KEY, NODE_ID, rawStore } from "./helpers/project-key.js";

describe("the label, never the key, is shown", () => {
  function uiDeps(store: SqlFactoryStore, clock: FakeClock): UiDeps {
    return {
      store,
      scanner: new PatternEgressScanner(async () => []),
      clock,
      lease_ms: 60_000,
      health: new HealthMonitor(async () => [{ ok: true, msg: "ok" }], clock),
    };
  }

  async function apiGet(d: UiDeps, path: string): Promise<unknown> {
    const r = await readApi(d, new URL(`http://127.0.0.1/api/v1${path}`), { method: "GET", url: `/api/v1${path}`, host: "127.0.0.1" });
    expect(r.status).toBe(200);
    return r.value;
  }

  it("the dashboard API links PRs through the project's label; the raw key never appears", async () => {
    const f = await rawStore();
    await saveProjectLabel(f.store, { key: KEY, label: "github.com/o/r" });
    const { item } = await f.store.createWorkItem({ ...issue(1), project: KEY }, system);
    await f.store.transition({ id: item.id, expected_version: 1, patch: { change_ref: "42", stage: "REVIEW" }, actor: system, reason: "x" });

    const list = await apiGet(uiDeps(f.store, f.clock), "/items");
    const detail = await apiGet(uiDeps(f.store, f.clock), `/items/${item.id}`);
    expect((list as { items: unknown[] }).items[0]).toMatchObject({ change_ref: "42", change_url: "https://github.com/o/r/pull/42" });
    expect((detail as { item: unknown }).item).toMatchObject({ change_ref: "42", change_url: "https://github.com/o/r/pull/42" });
    for (const json of [list, detail].map((v) => JSON.stringify(v))) {
      expect(json).not.toContain(KEY);
      expect(json).not.toContain(NODE_ID);
    }
  });

  it("a project with no stored label builds no PR link and never gives the key", async () => {
    const f = await rawStore();
    const { item } = await f.store.createWorkItem({ ...issue(1), project: KEY }, system);
    await f.store.transition({ id: item.id, expected_version: 1, patch: { change_ref: "42" }, actor: system, reason: "x" });
    const detail = await apiGet(uiDeps(f.store, f.clock), `/items/${item.id}`);
    expect((detail as { item: unknown }).item).toMatchObject({ change_ref: "42", change_url: null });
    expect(JSON.stringify(detail)).not.toContain(NODE_ID);
  });

  it("comments and log lines name the project by its label, never the key", async () => {
    const f = await rawStore();
    const log = recordingLog();
    const source = new FakeSource();
    const forge = new FakeForge(source);
    const cfg: FactoryConfig = { ...config, project: { key: KEY, label: "github.com/o/r" } };
    const controller = new ControllerRole({ store: f.store, source, forge, auth: new FakeAuth(), clock: f.clock, config: cfg, log, scanner: cleanScanner });

    // Startup line, then intake, triage, a rejection and an unreviewed merge: every path that comments or logs.
    const stop = new AbortController();
    stop.abort();
    await controller.run(stop.signal);
    source.queue.push({ kind: "item_requested", source: issueRef(7), requester: alice, title: "t", body: "b" });
    await controller.tickIntake();
    const run = (await claimNext(f.store, f.clock, w1, ["triage"]))!;
    await f.store.completeRun(run.id, run.lease!.token, { status: "succeeded", summary: "s", data: { spec: triageSpec } });
    await controller.tickRuns();
    forge.queue.push({ kind: "change_merged", change_ref: "77", head_branch: "feature/x", merge_sha: "m77", merger: alice });
    await controller.tickIntake();

    expect(log.lines.find((l) => l.msg === "controller started")?.fields).toEqual({ project: "github.com/o/r" });
    expect(source.comments.length).toBeGreaterThan(0);
    const text = JSON.stringify({ logs: log.lines, comments: source.comments.map((c) => [c.source, c.body, c.marker]) });
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(NODE_ID);
  });
});
