// The merge queue's lane in a merge-check run (design 05-sandbox-pool.md, Lanes): a queue entry's check asks for the
// lane's folder, skips the install when the folder kept node_modules for the merged lock file, and tells destroy how
// its install ended; the full suite asks for no lane. Fake sandbox: what it kept and what the merge changed are set per test.

import { describe, expect, it } from "vitest";
import { lockHash } from "../src/shared/kept-deps.js";
import { type FolderEnd, MERGE_QUEUE_LANE, type SandboxHandle, type SandboxSpec } from "../src/shared/sandbox.js";
import { pipeline } from "./helpers/harness.js";
import { issue, system } from "./helpers/store.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

const LOCK = '{"lockfileVersion":3,"v":1}\n';

describe("merge check run: the merge queue's lane", () => {
  /** `kept`: the lock text the folder kept node_modules for (none: nothing kept); `changed`: manifests the merge changed. */
  async function laneRun(o: { kept?: string; changed?: string[]; lock?: string; exits?: Record<string, number>; full?: boolean } = {}) {
    const f = await pipeline();
    const specs: SandboxSpec[] = [];
    const ends: (FolderEnd | undefined)[] = [];
    const commands: string[] = [];
    const create = f.sandbox.create.bind(f.sandbox);
    f.sandbox.create = async (spec) => {
      specs.push(spec);
      const h = await create(spec);
      return o.kept === undefined ? h : { ...h, kept_deps: lockHash(o.kept) };
    };
    const destroy = f.sandbox.destroy.bind(f.sandbox);
    // The fake's destroy takes no end; the run passes one, as to any Sandbox.
    f.sandbox.destroy = (async (h: SandboxHandle, end?: FolderEnd) => {
      ends.push(end);
      return destroy(h);
    }) as typeof f.sandbox.destroy;
    const exec = f.sandbox.exec.bind(f.sandbox);
    f.sandbox.exec = async (h, cmd, eo) => {
      const r = await exec(h, cmd, eo);
      if (cmd[0] === "git" && cmd.includes("cat-file") && cmd.at(-1)!.endsWith(":package-lock.json")) return { ...r, exit_code: 0, stdout: o.lock ?? LOCK };
      if (cmd[0] === "git" && cmd.includes("cat-file")) return { ...r, exit_code: 128, stdout: "" };
      if (cmd[0] === "git" && cmd.includes("diff") && cmd.includes("package-lock.json")) return { ...r, stdout: (o.changed ?? []).map((p) => `${p}\0`).join("") };
      if (cmd[0] === "git") return r;
      commands.push(cmd.join(" "));
      const exit = o.exits?.[cmd.join(" ")];
      return exit === undefined ? r : { ...r, exit_code: exit };
    };
    const { item } = await f.store.createWorkItem(issue(7), system);
    const input = o.full
      ? { merge_check: { base_ref: "main", branches: [], full_suite: { tip: null, ui: false } } }
      : { merge_check: { base_ref: "main", branches: [`factory/${item.id}`] } };
    const moved = await f.store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
      enqueue: { kind: "merge-check", idempotency_key: "mc-1", input },
    });
    if (!moved.ok) throw new Error("setup");
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true);
    const outcome = (await f.runs(moved.item, "merge-check"))[0]!.outcome;
    return { specs, ends, commands, outcome };
  }

  it("a queue entry's check asks for the lane, and with node_modules kept for an unchanged lock file runs no install", async () => {
    const r = await laneRun({ kept: LOCK });
    expect(r.specs.map((s) => s.lane)).toEqual([MERGE_QUEUE_LANE]);
    expect(r.commands).not.toContain("npm ci");
    expect(r.commands).toContain("npm test");
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
    expect(r.ends).toEqual([{ failed: false, deps_installed: true }]);
  });

  it("a merge that changes the lock file installs, though the folder kept node_modules for the base's", async () => {
    const r = await laneRun({ kept: LOCK, changed: ["package-lock.json"], lock: '{"lockfileVersion":3,"v":2}\n' });
    expect(r.commands[0]).toBe("npm ci");
    expect(r.ends).toEqual([{ failed: false, deps_installed: true }]);
  });

  it("a folder that kept nothing installs, and a failed install tells destroy the run failed", async () => {
    expect((await laneRun()).commands[0]).toBe("npm ci");
    const r = await laneRun({ exits: { "npm ci": 1 } });
    expect(r.outcome).toMatchObject({ status: "succeeded", data: { result: "red", why: "checks", command: "npm ci" } });
    expect(r.ends).toEqual([{ failed: true }]);
  });

  it("the full suite asks for no lane, so it never holds the queue's folder", async () => {
    const r = await laneRun({ full: true });
    expect(r.specs.map((s) => s.lane)).toEqual([undefined]);
  });
});
