import { describe, expect, it } from "vitest";
import { ACTIVITY } from "../src/api/capabilities/activity.js";
import { REGISTRY } from "../src/api/index.js";
import { registryWrites } from "../src/api/registry.js";
import { PENDING_RUN_PATH, isSourcePath } from "../src/ui/activity-ingest.js";
import { type ServerDeps, respond } from "../src/ui/server.js";
import { STEPS, TABLE, pair, poll, setup } from "./helpers/automation-pending-runs.js";

describe("the pending-run endpoint guard", () => {
  it("is a source path, matched exactly, and the declared capability activity.pending-run with permission source", () => {
    expect(isSourcePath(PENDING_RUN_PATH)).toBe(true);
    expect(isSourcePath(`${PENDING_RUN_PATH}/x`)).toBe(false);
    expect(ACTIVITY.find((c) => c.id === "activity.pending-run")).toMatchObject({ method: "POST", permission: "source", path: PENDING_RUN_PATH, area: "activity" });
    expect(registryWrites(REGISTRY, PENDING_RUN_PATH)).toBe(true);
  });

  it("answers 404 while plugins.activity_source is left out, and claims nothing", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    expect((await poll({ ...d, activity: undefined } as unknown as ServerDeps, { token })).status).toBe(404);
    expect((await store.db.all(`SELECT status FROM ${TABLE}`))).toEqual([{ status: "pending" }]);
  });

  it("claims the next pending run for the token's source, with no Origin or CSRF token", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    const run = (await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS })).run;
    const r = await poll(d, { token });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ run: { id: run.id, steps: STEPS, status: "claimed", claimed_by: "browser" } });
    expect(JSON.parse((await poll(d, { token })).body)).toEqual({ run: null });
  });

  it("gives each claimed step its typed value in the answer, by step number from 1", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePendingRun({ held_id: "hw_v", steps: STEPS, values: [{ step: 1, value: "hello" }] });
    expect(JSON.parse((await poll(d, { token })).body)).toMatchObject({ run: { values: [{ step: 1, value: "hello" }] } });
  });

  it("refuses a request without a localhost Host header and claims nothing", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    for (const host of ["evil.example.com", "127.0.0.1.evil.com:4310", undefined]) {
      const r = await respond(d, { method: "POST", url: PENDING_RUN_PATH, host, contentType: "application/json", body: JSON.stringify({ token }) });
      expect(r.status).toBe(403);
    }
    expect((await store.db.all(`SELECT status FROM ${TABLE}`))).toEqual([{ status: "pending" }]);
  });

  it("refuses a request without the pairing token, with an unknown one, or from a source turned off", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePendingRun({ held_id: "hw_1", steps: STEPS });
    expect((await poll(d, {})).status).toBe(401);
    expect((await poll(d, { token: "" })).status).toBe(401);
    expect((await poll(d, { token: "not-a-token" })).status).toBe(401);
    await store.setActivitySourceEnabled("browser", false);
    expect((await poll(d, { token })).status).toBe(403);
    expect((await store.db.all(`SELECT status FROM ${TABLE}`))).toEqual([{ status: "pending" }]);
  });
});
