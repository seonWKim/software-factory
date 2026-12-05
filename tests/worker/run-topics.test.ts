import { describe, expect, it } from "vitest";
import { SqliteDriver } from "../../src/impl/store/sqlite/sqlite-driver.js";
import { ensureDiscoveredTopicTables } from "../../src/runtime/index.js";
import { loadRegistry } from "../../src/runtime/registry/registry.js";
import { requirementsOf, topicTable, type TopicDescriptor } from "../../src/shared/topic.js";
import type { Envelope } from "../../src/shared/envelope.js";
import { RUN_REQUESTED } from "../../src/worker/topics/runs-requests.topic.js";
import { RUN_COMPLETED, RUN_FAILED } from "../../src/worker/topics/runs-results.topic.js";

const SRC = new URL("../../src", import.meta.url).pathname;
const registry = await loadRegistry(SRC);
const find = (name: string): TopicDescriptor => {
  const t = registry.topics.find((x) => x.descriptor.name === name);
  if (!t) throw new Error(`${name} not discovered`);
  return t.descriptor;
};
const msg = (type: string, subject: string, payload: Record<string, unknown>): Envelope =>
  ({ id: "m1", type, subject, payload }) as unknown as Envelope;

describe("run topics", () => {
  it("are discovered in the worker's topic files", () => {
    const files = Object.fromEntries(registry.topics.map((t) => [t.descriptor.name, t.file]));
    expect(files["runs.requests"]).toBe("worker/topics/runs-requests.topic.ts");
    expect(files["runs.results"]).toBe("worker/topics/runs-results.topic.ts");
    expect(find("runs.requests").owner).toBe("worker");
    expect(find("runs.results").owner).toBe("worker");
  });

  it("have bus tables with retries and dead-letter tables on a fresh migration", async () => {
    const driver = new SqliteDriver(":memory:");
    await driver.migrate();
    await ensureDiscoveredTopicTables("sqlite", driver, SRC);
    const rows = await driver.all("SELECT name FROM sqlite_master WHERE type = 'table'");
    const names = rows.map((r) => String(r.name));
    for (const topic of ["runs.requests", "runs.results"]) {
      const table = topicTable(topic);
      expect(names).toEqual(expect.arrayContaining([table, `${table}_retries`, `${table}_dead_letters`]));
    }
    await driver.close();
  });

  it("runs.requests is competing and requires the payload's list, sorted", () => {
    const t = find("runs.requests");
    expect(t.consumption).toBe("competing");
    expect(requirementsOf(t, msg(RUN_REQUESTED, "run-1", { requires: ["sandbox=docker", "agent=claude"] }))).toEqual([
      "agent=claude",
      "sandbox=docker",
    ]);
    expect(requirementsOf(t, msg(RUN_REQUESTED, "run-1", { requires: [] }))).toEqual([]);
  });

  it("runs.requests throws when requires is not a list of strings", () => {
    const t = find("runs.requests");
    for (const requires of [undefined, "sandbox=docker", [1], ["a=b", null]]) {
      expect(() => requirementsOf(t, msg(RUN_REQUESTED, "run-1", { requires }))).toThrow(/requires/);
    }
  });

  it("runs.results is partitioned by subject", () => {
    const t = find("runs.results");
    expect(t.consumption).toBe("partitioned");
    expect(t.partitionKey(msg(RUN_COMPLETED, "item-1", {}))).toBe("item-1");
  });

  it("have 7 days retention and the declared message kinds", () => {
    expect(find("runs.requests").retentionMs).toBe(7 * 86_400_000);
    expect(find("runs.results").retentionMs).toBe(7 * 86_400_000);
    expect(find("runs.requests").messages).toEqual({ RunRequested: "command" });
    expect(find("runs.results").messages).toEqual({ RunCompleted: "event", RunFailed: "event" });
  });

  it("export the message names as constants", () => {
    expect([RUN_REQUESTED, RUN_COMPLETED, RUN_FAILED]).toEqual(["RunRequested", "RunCompleted", "RunFailed"]);
  });
});
