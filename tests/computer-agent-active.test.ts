// The factory read for the Chrome extension's agent tab group (design 05-computer-use): computer.agent-active answers
// agent_active {since, ends_at} only while a desktop run holds the slot with Google Chrome in front at its last
// skip-list check, null otherwise; the pairing token in the body is checked as activity.ingest checks it.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { AGENT_FRONT_APP, COMPUTER } from "../src/api/capabilities/computer.js";
import { callWrite, registryWrites } from "../src/api/registry.js";
import { type ComputerRunDeps, runComputer } from "../src/computer/computer-run.js";
import type { ComputerApp } from "../src/interfaces/computer.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { UserId } from "../src/shared/types.js";
import type { ServerDeps } from "../src/ui/server.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { FakeComputer } from "./helpers/fake-computer.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner" as UserId;
const T0 = "2026-12-05T10:00:00.000Z";
const PATH = "/api/v1/computer/agent-active";
const CHROME: ComputerApp[] = [{ name: AGENT_FRONT_APP, front: true, window_title: "Docs" }, { name: "Finder", front: false, window_title: "" }];
const FINDER: ComputerApp[] = [{ name: "Finder", front: true, window_title: "Downloads" }, { name: AGENT_FRONT_APP, front: false, window_title: "Docs" }];

async function setup(source: string | null = "browser") {
  const { store, clock } = await newStore(new FakeClock(T0));
  const d = { store, scanner: cleanScanner, clock, activity: { source, skip_hosts: [], allow_hosts: [] } } as unknown as ServerDeps;
  return { store, clock, d };
}

async function pair(d: ServerDeps): Promise<string> {
  const r = await callWrite(REGISTRY, d, "day.pair", {}, OWNER);
  expect(r.status).toBe(200);
  return (r.value as { token: string }).token;
}

const read = (d: ServerDeps, body: Record<string, unknown>) => callWrite(REGISTRY, d, "computer.agent-active", body, OWNER);

/** A computer whose screenshot reads the capability, so a test sees the answer while the run holds the slot. */
class ReadingComputer extends FakeComputer {
  readonly seen: unknown[] = [];
  constructor(apps: ComputerApp[], private readonly look: () => Promise<unknown>) { super({ apps }); }
  override async screenshot() {
    this.seen.push(await this.look());
    return super.screenshot();
  }
}

describe("computer.agent-active", () => {
  it("is the declared capability at POST /api/v1/computer/agent-active with permission source", () => {
    expect(COMPUTER.find((c) => c.id === "computer.agent-active")).toMatchObject({ method: "POST", permission: "source", path: PATH, area: "computer" });
    expect(REGISTRY.capabilities.map((c) => c.id)).toContain("computer.agent-active");
    expect(registryWrites(REGISTRY, PATH)).toBe(true);
  });

  it("refuses a missing or unknown token, a source turned off, and answers 404 with no activity source", async () => {
    const { d } = await setup();
    expect((await read(d, {})).status).toBe(401);
    expect((await read(d, { token: "nope" })).status).toBe(401);
    const token = await pair(d);
    expect((await callWrite(REGISTRY, d, "day.set-source", { source: "browser", enabled: false }, OWNER)).status).toBe(200);
    expect((await read(d, { token })).status).toBe(403);
    const none = await setup(null);
    expect((await read(none.d, { token })).status).toBe(404);
  });

  it("answers 200 for a paired token when only the integrations entry names the source", async () => {
    const none = await setup(null);
    await none.store.setSettingOverride({ key: "integrations", project: "", value: JSON.stringify({ activity_source: "browser" }), actor: OWNER });
    const token = await pair(none.d);
    expect(await read(none.d, { token })).toMatchObject({ status: 200, value: { agent_active: null } });
  });

  it("reports an active run only between its start and its end, with since and ends_at and nothing else", async () => {
    const { store, clock, d } = await setup();
    const token = await pair(d);
    expect((await read(d, { token })).value).toEqual({ agent_active: null });
    expect(await store.claimComputerRun({ run_id: "cr_1", lease_ms: 60_000 })).toBe(true);
    expect(await store.setComputerRunFrontApp("cr_1", AGENT_FRONT_APP)).toBe(true);
    const during = await read(d, { token });
    expect(during).toMatchObject({ status: 200, value: { agent_active: { since: T0, ends_at: "2026-12-05T10:01:00.000Z" } } });
    expect(Object.keys((during.value as { agent_active: object }).agent_active).sort()).toEqual(["ends_at", "since"]);
    clock.advance(30_000);
    expect(await store.releaseComputerRun("cr_1")).toBe(true);
    expect((await read(d, { token })).value).toEqual({ agent_active: null });
  });

  it("reports nothing once ends_at passed, as after a crash that never released the slot", async () => {
    const { store, clock, d } = await setup();
    const token = await pair(d);
    await store.claimComputerRun({ run_id: "cr_1", lease_ms: 60_000 });
    await store.setComputerRunFrontApp("cr_1", AGENT_FRONT_APP);
    clock.advance(59_999);
    expect((await read(d, { token })).value).not.toEqual({ agent_active: null });
    clock.advance(1);
    expect((await read(d, { token })).value).toEqual({ agent_active: null });
    expect(await store.setComputerRunFrontApp("cr_1", AGENT_FRONT_APP)).toBe(false);
  });

  it("a desktop run with Google Chrome in front publishes the active state while it runs, and none after", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    const computer = new ReadingComputer(CHROME, async () => (await read(d, { token })).value);
    const deps: ComputerRunDeps = { computer, store, scanner: cleanScanner, banks: [], newRunId: () => "cr_1" };
    expect(await runComputer(deps, [{ kind: "screenshot" }], true)).toMatchObject({ status: "done" });
    expect(computer.seen).toEqual([{ agent_active: { since: T0, ends_at: expect.any(String) } }]);
    expect((await read(d, { token })).value).toEqual({ agent_active: null });
  });

  it("a desktop run whose front app is not Google Chrome publishes no active state", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    const computer = new ReadingComputer(FINDER, async () => (await read(d, { token })).value);
    const deps: ComputerRunDeps = { computer, store, scanner: cleanScanner, banks: [], newRunId: () => "cr_1" };
    expect(await runComputer(deps, [{ kind: "screenshot" }, { kind: "screenshot" }], true)).toMatchObject({ status: "done" });
    expect(computer.seen).toEqual([{ agent_active: null }, { agent_active: null }]);
  });

  it("a new run starts with no front app, so the last run's Chrome never leaks into it", async () => {
    const { store, clock, d } = await setup();
    const token = await pair(d);
    await store.claimComputerRun({ run_id: "cr_1", lease_ms: 1000 });
    await store.setComputerRunFrontApp("cr_1", AGENT_FRONT_APP);
    clock.advance(1000);
    await store.claimComputerRun({ run_id: "cr_2", lease_ms: 1000 });
    expect(await store.liveComputerRun()).toMatchObject({ front_app: null });
    expect((await read(d, { token })).value).toEqual({ agent_active: null });
  });

  it("a desktop run completes as before with no activity source configured", async () => {
    const { store } = await setup(null);
    const deps: ComputerRunDeps = { computer: new FakeComputer({ apps: CHROME }), store, scanner: cleanScanner, banks: [], newRunId: () => "cr_1" };
    expect(await runComputer(deps, [{ kind: "screenshot" }], true)).toMatchObject({ status: "done", reason: null });
  });
});
