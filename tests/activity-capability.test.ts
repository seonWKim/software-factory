import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { ACTIVITY } from "../src/api/capabilities/activity.js";
import { callCapability, callWrite } from "../src/api/registry.js";
import type { UserId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { NewActivityEvent } from "../src/interfaces/factory-store.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// day.recent and day.clear (design 08-activity; activity.recent and activity.clear before phase 2 of 3 of
// local-task-tk_eae21a62-phase-2): the stored activity events, newest first, and their clearing, declared in
// src/api/capabilities/activity.ts. The intake that takes events is tested in tests/activity-ingest.test.ts.

const OWNER = "local:owner" as UserId;
const event = (host: string, at: string): NewActivityEvent => ({ source: "fake", host, url: `https://${host}/`, title: host, at: at as NewActivityEvent["at"] });

async function seeded() {
  const { store, clock } = await newStore(new FakeClock("2026-12-04T10:00:00.000Z"));
  await store.addActivityEvents([event("a.com", "2026-12-04T09:00:00.000Z"), event("b.com", "2026-12-04T09:30:00.000Z")]);
  const d = { store, scanner: cleanScanner, clock } as unknown as ServerDeps;
  return { store, d };
}

describe("day.recent and day.clear", () => {
  it("are declared in src/api/capabilities/activity.ts: recent a GET read, clear a POST of the owner", () => {
    expect(ACTIVITY.find((c) => c.id === "day.recent")).toMatchObject({ method: "GET", permission: "read", path: "/api/v1/activity/events" });
    expect(ACTIVITY.find((c) => c.id === "day.clear")).toMatchObject({ method: "POST", permission: "owner", path: "/api/v1/activity/events/clear" });
    expect(REGISTRY.capabilities.map((c) => c.id)).toEqual(expect.arrayContaining(["day.recent", "day.clear"]));
  });

  it("day.recent lists the stored events newest first, up to limit", async () => {
    const { d } = await seeded();
    const all = await callCapability(REGISTRY, d, "day.recent", {}, new Withholder(cleanScanner));
    expect(all.status).toBe(200);
    expect((all.value as { events: { host: string }[] }).events.map((e) => e.host)).toEqual(["b.com", "a.com"]);
    expect((all.value as { events: object[] }).events[0]).toMatchObject({ source: "fake", url: "https://b.com/", title: "b.com", at: "2026-12-04T09:30:00.000Z" });
    const one = await callCapability(REGISTRY, d, "day.recent", { limit: 1 }, new Withholder(cleanScanner));
    expect((one.value as { events: { host: string }[] }).events.map((e) => e.host)).toEqual(["b.com"]);
  });

  it("day.clear deletes every stored event and says how many", async () => {
    const { store, d } = await seeded();
    expect(await callWrite(REGISTRY, d, "day.clear", {}, OWNER)).toMatchObject({ status: 200, value: { cleared: 2 } });
    expect(await store.listActivityEvents(10)).toEqual([]);
    expect(await callWrite(REGISTRY, d, "day.clear", {}, OWNER)).toMatchObject({ status: 200, value: { cleared: 0 } });
  });
});
