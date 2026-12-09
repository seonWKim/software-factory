// The wait split (design 06-efficiency): an item's state changes cut into intervals, one cause each, so the hours by
// cause add up to its time; a cause no interval had is null (no data), never 0; a split parent's phases_open time is
// labelled as counted elsewhere and left out of the shares.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WAIT_CAUSES, type WaitInterval, causeOf, waitCauses, waitSplit } from "../src/core/flow-waits.js";
import type { BlockedOn, Run, Stage, StateChange, Timestamp, WorkItemId } from "../src/shared/types.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString() as Timestamp;
const ID = "wi_a" as WorkItemId;

type Fields = { stage?: [Stage, Stage]; blocked_on?: [BlockedOn, BlockedOn]; blocked_reason?: [string | null, string | null] };
let version = 0;
function change(atH: number, f: Fields, reason = "x"): StateChange {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, v] of Object.entries(f)) changes[k] = { from: v[0], to: v[1] };
  return { id: `sc${++version}`, work_item_id: ID, version, at: iso(T0 + atH * HOUR), actor: { kind: "system", id: "test" }, reason, changes, detail: null } as StateChange;
}
function run(startH: number, endH: number | null): Run {
  return { id: `r${startH}`, work_item_id: ID, kind: "triage", started_at: iso(T0 + startH * HOUR), finished_at: endH === null ? null : iso(T0 + endH * HOUR) } as Run;
}
const hours = (xs: readonly WaitInterval[]) => xs.reduce((s, i) => s + (i.to - i.from), 0) / HOUR;

describe("waitCauses", () => {
  it("is pure: no store import", () => {
    const src = readFileSync(new URL("../src/core/flow-waits.ts", import.meta.url), "utf8");
    const imports = src.split("\n").filter((l) => l.startsWith("import"));
    expect(imports.some((l) => /store|interfaces\//i.test(l))).toBe(false);
  });

  it("gives each state its one cause", () => {
    const s = (stage: Stage, blocked_on: BlockedOn, blocked_reason: string | null = null) => causeOf({ stage, blocked_on, blocked_reason });
    expect(s("NEW", "human", "spec_pending: approve")).toBe("owner");
    expect(s("NEW", "upstream", "phase_hold")).toBe("phase_hold");
    expect(s("READY", "upstream", "phases_open")).toBe("phases_open");
    expect(s("READY", "dependency", "#12")).toBe("dependency");
    expect(s("REVIEW", "ci", "main is red: test x")).toBe("main_red");
    expect(s("REVIEW", "ci", "checks running")).toBe("ci");
    expect(s("READY", "none")).toBe("queued");
    expect(s("RUNNING", "none")).toBe("running");
    expect(s("REVIEW", "none")).toBe("running");
    for (const b of ["budget", "upstream", "outbound"] as const) expect(s("READY", b, "y")).toBe("other");
  });

  it("splits a fixture item's known history: the hours by cause add up to its total time", () => {
    const changes = [
      change(0, { stage: ["NEW", "NEW"] }, "intake"),
      change(2, { blocked_on: ["none", "human"], blocked_reason: [null, "spec_pending: approve the spec"] }),
      change(7, { stage: ["NEW", "READY"], blocked_on: ["human", "none"], blocked_reason: ["spec_pending: approve the spec", null] }),
      change(8, { stage: ["READY", "RUNNING"] }),
      change(11, { stage: ["RUNNING", "REVIEW"], blocked_on: ["none", "ci"], blocked_reason: [null, "checks running"] }),
      change(12, { blocked_reason: ["checks running", "main is red: a test"] }),
      change(15, { blocked_on: ["ci", "dependency"], blocked_reason: ["main is red: a test", "#9"] }),
      change(16, { blocked_on: ["dependency", "human"], blocked_reason: ["#9", "merge_pending"] }),
      change(18, { blocked_on: ["human", "budget"], blocked_reason: ["merge_pending", "daily budget"] }),
      change(19, { blocked_on: ["budget", "none"], blocked_reason: ["daily budget", null] }),
    ];
    const created = T0, merged = T0 + 20 * HOUR;
    const xs = waitCauses([...changes].reverse(), [run(0, 1)], created, merged);
    expect(hours(xs)).toBe(20);
    const split = waitSplit(xs);
    const sum = WAIT_CAUSES.reduce((s, c) => s + (split.causes[c]?.hours ?? 0), 0);
    expect(sum).toBeCloseTo(20);
    expect(split.hours).toBeCloseTo(20);
    expect(split.causes.running!.hours).toBe(1 + 3 + 1);
    expect(split.causes.queued!.hours).toBe(1 + 1);
    expect(split.causes.owner!.hours).toBe(7);
    expect(split.owner_reasons).toEqual({ spec_pending: 5, merge_pending: 2 });
    expect(split.causes.ci!.hours).toBe(1);
    expect(split.causes.main_red!.hours).toBe(3);
    expect(split.causes.dependency!.hours).toBe(1);
    expect(split.causes.other!.hours).toBe(1);
    expect(xs.map((x) => x.cause).slice(0, 3)).toEqual(["running", "queued", "owner"]);
  });

  it("on a range of 24h, a cause no item had is null (no data), never 0", () => {
    const to = T0 + 24 * HOUR;
    const changes = [change(-48, { stage: ["NEW", "READY"] }), change(5, { stage: ["READY", "RUNNING"] })];
    const xs = waitCauses(changes, [], to - 24 * HOUR, to);
    expect(hours(xs)).toBe(24);
    const split = waitSplit(xs);
    expect(split.causes.queued!.hours).toBe(5);
    expect(split.causes.running!.share).toBeCloseTo(19 / 24);
    for (const c of ["owner", "dependency", "phase_hold", "phases_open", "ci", "main_red", "other"] as const) expect(split.causes[c]).toBeNull();
    expect(waitSplit([]).causes.queued).toBeNull();
  });

  it("labels a split parent's phases_open time as counted elsewhere and leaves it out of the shares", () => {
    const changes = [
      change(0, { stage: ["NEW", "READY"] }),
      change(1, { blocked_on: ["none", "upstream"], blocked_reason: [null, "phases_open"] }),
      change(9, { stage: ["READY", "REVIEW"], blocked_on: ["upstream", "none"], blocked_reason: ["phases_open", null] }),
    ];
    const xs = waitCauses(changes, [], T0, T0 + 10 * HOUR);
    expect(hours(xs)).toBe(10);
    const split = waitSplit(xs);
    expect(split.causes.phases_open).toEqual({ hours: 8, share: null, counted: false });
    expect(split.hours).toBe(2);
    expect(split.causes.queued).toEqual({ hours: 1, share: 0.5, counted: true });
    expect(split.causes.running).toEqual({ hours: 1, share: 0.5, counted: true });
  });

  it("leaves CLOSED time out and clips to the range", () => {
    const changes = [change(0, { stage: ["NEW", "READY"] }), change(3, { stage: ["READY", "CLOSED"] })];
    const xs = waitCauses(changes, [], T0 + HOUR, T0 + 10 * HOUR);
    expect(xs).toEqual([{ from: T0 + HOUR, to: T0 + 3 * HOUR, stage: "READY", cause: "queued", reason: null }]);
  });
});
