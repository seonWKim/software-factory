import { describe, expect, it } from "vitest";
import type { UserId } from "../src/shared/types.js";
import { ACTIVITY } from "../src/api/capabilities/activity.js";
import { REGISTRY } from "../src/api/index.js";
import { callWrite, registryMaxBody, registryWrites } from "../src/api/registry.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { AutomationStep } from "../src/shared/step-browser.js";
import { PENDING_RUN_PATH, isSourcePath } from "../src/ui/activity-ingest.js";
import { type ServerDeps, respond } from "../src/ui/server.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// The step browser's endpoints (design 08-schedules-actions): the source that claimed a pending automation run reports
// each step's outcome (POST /api/v1/automation/pending/:id/step) and finishes the run once (/finish), behind the same
// pairing token as activity.pending-run, with no Origin or CSRF token.

const TABLE = "controller_automation_pending_runs";
const OWNER = "local:owner" as UserId;
const STEPS: AutomationStep[] = [
  { action: "click", role: "button", name: "Deploy", url: "https://ci.example.com/build" },
  { action: "submit", role: "form", name: "Confirm", url: "https://ci.example.com/build" },
];

async function setup() {
  const { store, clock } = await newStore(new FakeClock("2026-12-05T10:00:00.000Z"));
  const d = { store, scanner: cleanScanner, clock, activity: { source: "browser", skip_hosts: [], allow_hosts: [] } } as unknown as ServerDeps;
  const r = await callWrite(REGISTRY, d, "day.pair", {}, OWNER);
  const token = (r.value as { token: string }).token;
  return { store, clock, d, token };
}

const post = (d: ServerDeps, url: string, body: unknown) =>
  respond(d, { method: "POST", url, host: "127.0.0.1:4310", contentType: "application/json", body: JSON.stringify(body) });
const stepPath = (id: string) => `${PENDING_RUN_PATH}/${id}/step`;
const finishPath = (id: string) => `${PENDING_RUN_PATH}/${id}/finish`;

/** A run queued and claimed by the paired browser source. */
async function claimed(s: Awaited<ReturnType<typeof setup>>, held_id = "hw_1") {
  const run = (await s.store.enqueuePendingRun({ held_id, steps: STEPS })).run;
  const r = await post(s.d, PENDING_RUN_PATH, { token: s.token });
  expect(JSON.parse(r.body)).toMatchObject({ run: { id: run.id, status: "claimed" } });
  return run;
}

const row = async (s: Awaited<ReturnType<typeof setup>>, id: string) =>
  (await s.store.db.all(`SELECT status, reason, finished_at, claimed_by, typed_values, step_results FROM ${TABLE} WHERE id = ?`, [id]))[0];

describe("POST /api/v1/automation/pending/:id/step", () => {
  it("records each step's outcome in step_results, url when ok and reason when not, and keeps the run claimed", async () => {
    const s = await setup();
    const run = await claimed(s);
    const a = await post(s.d, stepPath(run.id), { token: s.token, step: 1, ok: true, url: "https://ci.example.com/build", reason: "ignored" });
    expect(a.status).toBe(200);
    expect(JSON.parse(a.body)).toEqual({ recorded: true });
    const b = await post(s.d, stepPath(run.id), { token: s.token, step: 2, ok: false, url: "https://ignored", reason: "no such form" });
    expect(b.status).toBe(200);
    const r = await row(s, run.id);
    expect(r).toMatchObject({ status: "claimed", claimed_by: "browser" });
    expect(JSON.parse(String(r!.step_results))).toEqual([
      { step: 1, ok: true, url: "https://ci.example.com/build", reason: null },
      { step: 2, ok: false, url: null, reason: "no such form" },
    ]);
    expect((await s.store.getPendingRun(run.id))?.step_results).toHaveLength(2);
  });

  it("answers 400 for a step number outside the run's steps and records nothing", async () => {
    const s = await setup();
    const run = await claimed(s);
    for (const step of [0, -1, STEPS.length + 1]) {
      expect((await post(s.d, stepPath(run.id), { token: s.token, step, ok: true })).status).toBe(400);
    }
    expect((await row(s, run.id))!.step_results).toBeNull();
  });
});

const shotPath = (id: string) => `${PENDING_RUN_PATH}/${id}/screenshot`;
const SHOT = "data:image/jpeg;base64,/9j/AAAA";

describe("POST /api/v1/automation/pending/:id/screenshot", () => {
  it("is a source path, stores the claimed run's one screenshot, and answers 409 for a second", async () => {
    const s = await setup();
    const run = await claimed(s);
    expect(isSourcePath(shotPath(run.id))).toBe(true);
    const r = await post(s.d, shotPath(run.id), { token: s.token, screenshot: SHOT });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ recorded: true });
    expect((await s.store.db.all(`SELECT screenshot FROM ${TABLE} WHERE id = ?`, [run.id]))[0]).toEqual({ screenshot: SHOT });
    expect((await post(s.d, shotPath(run.id), { token: s.token, screenshot: SHOT })).status).toBe(409);
  });

  it("refuses a missing or unknown token, an unknown or unclaimed run, a finished run, and a body that is not a JPEG data URL", async () => {
    const s = await setup();
    const run = await claimed(s, "hw_2");
    const queued = (await s.store.enqueuePendingRun({ held_id: "hw_q", steps: STEPS })).run;
    expect((await post(s.d, shotPath(queued.id), { token: s.token, screenshot: SHOT })).status).toBe(409);
    expect((await post(s.d, shotPath(run.id), { screenshot: SHOT })).status).toBe(401);
    expect((await post(s.d, shotPath(run.id), { token: "nope", screenshot: SHOT })).status).toBe(401);
    expect((await post(s.d, shotPath("apr_unknown"), { token: s.token, screenshot: SHOT })).status).toBe(404);
    expect((await post(s.d, shotPath(run.id), { token: s.token, screenshot: "data:text/html;base64,AA" })).status).toBe(400);
    await post(s.d, finishPath(run.id), { token: s.token, status: "done", reason: "" });
    expect((await post(s.d, shotPath(run.id), { token: s.token, screenshot: SHOT })).status).toBe(409);
  });

  it("declares a 1 MB body limit, so the server answers 413 for a larger body before the route runs", () => {
    expect(registryMaxBody(REGISTRY, shotPath("apr_1"))).toBe(1_048_576);
  });
});

describe("POST /api/v1/automation/pending/:id/finish", () => {
  it("moves a claimed run to done once, removes its typed values, and a second finish answers 409", async () => {
    const s = await setup();
    const run = await claimed(s);
    await s.store.db.run(`UPDATE ${TABLE} SET typed_values = ? WHERE id = ?`, [JSON.stringify({ 1: "secret" }), run.id]);
    s.clock.advance(4000);
    const r = await post(s.d, finishPath(run.id), { token: s.token, status: "done", reason: "all steps ran" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ id: run.id, status: "done", reason: "all steps ran" });
    expect(await row(s, run.id)).toMatchObject({ status: "done", reason: "all steps ran", finished_at: "2026-12-05T10:00:04.000Z", typed_values: null });
    expect((await post(s.d, finishPath(run.id), { token: s.token, status: "failed", reason: "again" })).status).toBe(409);
    expect(await row(s, run.id)).toMatchObject({ status: "done", reason: "all steps ran" });
  });

  it("moves a claimed run to failed with its reason", async () => {
    const s = await setup();
    const run = await claimed(s);
    const r = await post(s.d, finishPath(run.id), { token: s.token, status: "failed", reason: "step 2: no such form" });
    expect(JSON.parse(r.body)).toEqual({ id: run.id, status: "failed", reason: "step 2: no such form" });
    expect(await row(s, run.id)).toMatchObject({ status: "failed", reason: "step 2: no such form" });
  });

  it("answers 400 for a status other than done or failed", async () => {
    const s = await setup();
    const run = await claimed(s);
    expect((await post(s.d, finishPath(run.id), { token: s.token, status: "claimed", reason: "x" })).status).toBe(400);
    expect(await row(s, run.id)).toMatchObject({ status: "claimed" });
  });
});

describe("the run a step or finish names", () => {
  it("answers 404 for an unknown run id", async () => {
    const s = await setup();
    expect((await post(s.d, stepPath("apr_unknown"), { token: s.token, step: 1, ok: true })).status).toBe(404);
    expect((await post(s.d, finishPath("apr_unknown"), { token: s.token, status: "done", reason: "x" })).status).toBe(404);
  });

  it("answers 409 for a run still pending, one another source claimed, or one already finished", async () => {
    const s = await setup();
    const pending = (await s.store.enqueuePendingRun({ held_id: "hw_p", steps: STEPS })).run;
    expect((await post(s.d, stepPath(pending.id), { token: s.token, step: 1, ok: true })).status).toBe(409);
    expect((await post(s.d, finishPath(pending.id), { token: s.token, status: "done", reason: "x" })).status).toBe(409);

    const other = (await s.store.claimPendingRun("other"))!;
    expect(other.id).toBe(pending.id);
    expect((await post(s.d, stepPath(other.id), { token: s.token, step: 1, ok: true })).status).toBe(409);
    expect((await post(s.d, finishPath(other.id), { token: s.token, status: "done", reason: "x" })).status).toBe(409);
    expect(await row(s, other.id)).toMatchObject({ status: "claimed", claimed_by: "other", step_results: null });

    const mine = await claimed(s, "hw_mine");
    expect((await post(s.d, finishPath(mine.id), { token: s.token, status: "done", reason: "ran" })).status).toBe(200);
    expect((await post(s.d, stepPath(mine.id), { token: s.token, step: 1, ok: true })).status).toBe(409);
    expect((await row(s, mine.id))!.step_results).toBeNull();
  });
});

describe("the pairing token on the step and finish routes", () => {
  it("answers 401 for a missing or unknown token and 403 for a source turned off, changing nothing", async () => {
    const s = await setup();
    const run = await claimed(s);
    for (const [path, body] of [[stepPath(run.id), { step: 1, ok: true }], [finishPath(run.id), { status: "done", reason: "x" }]] as const) {
      expect((await post(s.d, path, body)).status).toBe(401);
      expect((await post(s.d, path, { ...body, token: "" })).status).toBe(401);
      expect((await post(s.d, path, { ...body, token: "not-a-token" })).status).toBe(401);
    }
    await s.store.setActivitySourceEnabled("browser", false);
    expect((await post(s.d, stepPath(run.id), { token: s.token, step: 1, ok: true })).status).toBe(403);
    expect((await post(s.d, finishPath(run.id), { token: s.token, status: "done", reason: "x" })).status).toBe(403);
    expect(await row(s, run.id)).toMatchObject({ status: "claimed", step_results: null });
  });

  it("answers 404 while plugins.activity_source is left out", async () => {
    const s = await setup();
    const run = await claimed(s);
    const off = { ...s.d, activity: undefined } as unknown as ServerDeps;
    expect((await post(off, stepPath(run.id), { token: s.token, step: 1, ok: true })).status).toBe(404);
    expect((await post(off, finishPath(run.id), { token: s.token, status: "done", reason: "x" })).status).toBe(404);
    expect(await row(s, run.id)).toMatchObject({ status: "claimed", step_results: null });
  });

  it("refuses a request without a localhost Host header", async () => {
    const s = await setup();
    const run = await claimed(s);
    const r = await respond(s.d, { method: "POST", url: stepPath(run.id), host: "evil.example.com", contentType: "application/json", body: JSON.stringify({ token: s.token, step: 1, ok: true }) });
    expect(r.status).toBe(403);
  });

  it("declares both routes as source capabilities, and the source path guard takes exactly their full shape", () => {
    expect(ACTIVITY.find((c) => c.id === "activity.pending-step")).toMatchObject({ method: "POST", permission: "source", path: "/api/v1/automation/pending/:id/step" });
    expect(ACTIVITY.find((c) => c.id === "activity.pending-finish")).toMatchObject({ method: "POST", permission: "source", path: "/api/v1/automation/pending/:id/finish" });
    expect(registryWrites(REGISTRY, stepPath("apr_1"))).toBe(true);
    expect(registryWrites(REGISTRY, finishPath("apr_1"))).toBe(true);
    expect(isSourcePath(stepPath("apr_1"))).toBe(true);
    expect(isSourcePath(finishPath("apr_1"))).toBe(true);
    for (const path of [
      `${PENDING_RUN_PATH}//step`, `${PENDING_RUN_PATH}/a/b/step`, `${PENDING_RUN_PATH}/apr_1/step/`, `${PENDING_RUN_PATH}/apr_1/stepx`,
      `${PENDING_RUN_PATH}/apr_1/finish/x`, `${PENDING_RUN_PATH}/apr_1`, `${PENDING_RUN_PATH}/apr_1/cancel`, `/x${stepPath("apr_1")}`,
      "/api/v1/automation/other/apr_1/step",
    ]) expect(isSourcePath(path), path).toBe(false);
  });
});
