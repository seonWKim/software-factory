// logs.tail (design 04-chat-agent, 09-api-registry): the last lines of a process log of the state folder, each line a
// string the Withholder scans; an unknown source is refused, the answer is cut to the line limit; one GET read
// capability in the feature map that the chat (call_feature), the dashboard and `factory logs tail` all call.
// Fakes only: a temp log folder, a pattern scanner with a known secret, a fake clock.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOGS, LOGS_TAIL_MAX_LINES } from "../src/api/capabilities/logs.js";
import { REGISTRY } from "../src/api/index.js";
import { readFeatureMap } from "../src/api/feature-map.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { ConsoleLogger, LOG_SOURCES, logSourceOf, logToFiles } from "../src/impl/log/console-logger.js";
import { HealthMonitor } from "../src/ui/health.js";
import { respond } from "../src/ui/server.js";
import type { UiSettings } from "../src/ui/settings-api.js";
import { newStore } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";

const SECRET = "hunter2-log-secret";

async function deps(dir: string) {
  const clock = new FakeClock("2026-12-12T09:00:00.000Z");
  const { store } = await newStore(clock);
  const settings = { base: { file: {}, layers: { defaults: {}, projects: {} } }, logs: { dir } } as unknown as UiSettings;
  const d = { store, scanner: new PatternEgressScanner(async () => [SECRET]), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), settings };
  const get = async (query: string) => {
    const r = await respond(d as never, { method: "GET", url: `/api/v1/logs/tail?${query}`, host: "127.0.0.1:4310", origin: "", contentType: "", csrfToken: "", body: "" });
    return { status: r.status, value: JSON.parse(String(r.body)) as { source?: string; lines?: string[]; truncated?: boolean; error?: string } };
  };
  return { get };
}

const event = (i: number, msg = `step ${i}`) => JSON.stringify({ at: "2026-12-12T09:00:00.000Z", level: "info", component: "worker", msg, n: i });

describe("logs.tail answers the last lines of a worker log", () => {
  it("answers the last lines in order, each line withheld when it holds a secret", async () => {
    const dir = tempDir("logs-");
    writeFileSync(join(dir, "worker.log"), [event(1), event(2, `token ${SECRET}`), event(3)].join("\n") + "\n");
    const { get } = await deps(dir);
    const r = await get("source=worker&lines=2");
    expect(r.status).toBe(200);
    expect(r.value.source).toBe("worker");
    expect(r.value.lines).toHaveLength(2);
    expect(r.value.lines![0]).toMatch(/^\[withheld/);
    expect(r.value.lines![1]).toBe(event(3));
    expect(JSON.stringify(r.value)).not.toContain(SECRET);
  });

  it("a ConsoleLogger appends to its source's file once logToFiles names the folder", async () => {
    const dir = tempDir("logs-");
    logToFiles(dir);
    try {
      new ConsoleLogger(new FakeClock("2026-12-12T09:00:00.000Z"), "worker").info("claimed", { item: "wi_1" });
      new ConsoleLogger(new FakeClock("2026-12-12T09:00:00.000Z"), "outbound").info("flushed");
    } finally {
      logToFiles(null);
    }
    expect(readFileSync(join(dir, "worker.log"), "utf8")).toContain('"msg":"claimed"');
    expect(readFileSync(join(dir, "loop.log"), "utf8")).toContain('"msg":"flushed"');
    const { get } = await deps(dir);
    expect((await get("source=worker")).value.lines!.some((l) => l.includes("claimed"))).toBe(true);
  });

  it("a log that does not exist yet answers no lines", async () => {
    const { get } = await deps(tempDir("logs-"));
    expect((await get("source=controller")).value).toEqual({ source: "controller", lines: [], truncated: false });
  });
});

describe("logs.tail refuses an unknown source and cuts its answer", () => {
  it("refuses an unknown source with 400, naming the logs, and reads no file", async () => {
    const dir = tempDir("logs-");
    writeFileSync(join(dir, "secrets.log"), "nope\n");
    const { get } = await deps(dir);
    for (const source of ["secrets", "../worker", "worker.log"]) {
      const r = await get(`source=${encodeURIComponent(source)}`);
      expect(r.status, source).toBe(400);
      expect(r.value.error).toContain("controller, worker, loop");
    }
  });

  it("cuts a larger lines to the limit and says older lines were left out", async () => {
    const dir = tempDir("logs-");
    const many = Array.from({ length: LOGS_TAIL_MAX_LINES + 50 }, (_, i) => event(i));
    writeFileSync(join(dir, "worker.log"), many.join("\n") + "\n");
    const { get } = await deps(dir);
    const r = await get(`source=worker&lines=${LOGS_TAIL_MAX_LINES * 5}`);
    expect(r.status).toBe(200);
    expect(r.value.lines).toHaveLength(LOGS_TAIL_MAX_LINES);
    expect(r.value.lines!.at(-1)).toBe(many.at(-1));
    expect(r.value.truncated).toBe(true);
    expect((await get("source=worker&lines=0")).status).toBe(400);
  });
});

describe("logs.tail is one GET read capability", () => {
  it("is GET with permission read, registered and listed in the feature map", () => {
    const c = LOGS.find((x) => x.id === "logs.tail")!;
    expect(c).toMatchObject({ method: "GET", permission: "read", path: "/api/v1/logs/tail" });
    expect(REGISTRY.capabilities.map((x) => x.id)).toContain("logs.tail");
    const map = readFeatureMap(REGISTRY, "/api/v1/feature-map/capabilities") as { value: { capabilities: { id: string }[] } };
    expect(map.value.capabilities.map((x) => x.id)).toContain("logs.tail");
  });

  it("declares every line as a string, so the Withholder scans each one", () => {
    const out = LOGS.find((x) => x.id === "logs.tail")!.output.json() as { properties: { lines: { items: { type: string } } } };
    expect(out.properties.lines.items.type).toBe("string");
  });

  it("names the sources console-logger writes, and each component goes to one of them", () => {
    const out = LOGS.find((x) => x.id === "logs.tail")!.output.json() as { properties: { source: { enum: string[] } } };
    expect(out.properties.source.enum).toEqual([...LOG_SOURCES]);
    expect([logSourceOf("controller"), logSourceOf("worker"), logSourceOf("schedule")]).toEqual(["controller", "worker", "loop"]);
  });

  it("factory logs tail is a command whose code calls only logs.tail", async () => {
    const { loadCommands } = await import("../src/cli/index.js");
    expect((await loadCommands()).has("logs")).toBe(true);
    const src = readFileSync(join(import.meta.dirname, "..", "src", "cli", "handlers", "logs", "logs.command.ts"), "utf8");
    expect([...new Set(src.match(/"[a-z_]+\.[a-z_]+"/g))]).toEqual(['"logs.tail"']);
  });
});
