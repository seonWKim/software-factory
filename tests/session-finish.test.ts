import { describe, expect, it } from "vitest";
import type { FactoryConfig } from "../src/shared/config-types.js";
import type { WorkItem } from "../src/shared/types.js";
import { STORE_BRANCH } from "../src/shared/tool-broker.js";
import { config, recordingLog } from "./helpers/fakes/config.js";
import type { FakeSandbox } from "./helpers/fakes/runner.js";
import { AWS_SHAPED, type H, harness, started } from "./helpers/harness.js";

/** The commands a finish ran: a session's first command is its start's install. */
const ran = (sb: FakeSandbox) => sb.commands.slice(1);

describe("session note and status", () => {
  it("stores a note after the egress scan; a flagged note is refused with the rule name and nothing is stored", async () => {
    const h = await started();
    const { it0 } = h;
    expect((await h.sessions.note({ text: "tried the parser first" })).ok).toBe(true);
    const flagged = await h.sessions.note({ text: `key ${AWS_SHAPED} leaked` });
    expect(flagged.ok).toBe(false);
    expect(flagged.lines.join("\n")).toContain("aws_access_key");
    expect((await h.runs(it0.id, "interactive"))[0]!.session_notes.map((n) => n.text)).toEqual(["tried the parser first"]);
  });

  it("prints the item, the run, the lease expiry and the result of the last finish attempt", async () => {
    const h = await started();
    const { it0 } = h;
    const run = (await h.runs(it0.id, "interactive"))[0]!;
    const first = (await h.sessions.status()).lines.join("\n");
    for (const s of [`item: ${it0.id} (o/r#1) RUNNING`, `run: ${run.id} running, actor github:1`, `lease: expires ${run.lease!.expires_at}`, "last finish: none yet"]) {
      expect(first).toContain(s);
    }
    h.sandbox.exits["npm test"] = 1;
    await h.sessions.finish({});
    expect((await h.sessions.status(it0.id)).lines.join("\n")).toMatch(/last finish: \S+ refused: tests: `npm test` exited 1/);
  });

  it("--transcript on start and note stores an http or https URL after the egress scan", async () => {
    const h = await harness();
    const it0 = await h.running(1);
    const url = async () => (await h.runs(it0.id, "interactive"))[0]!.transcript_url;
    expect((await h.start(it0.id, { transcript: "ftp://example.com/t" })).ok).toBe(false);
    expect((await h.start(it0.id, { transcript: "https://example.com/t/1" })).ok).toBe(true);
    expect(await url()).toBe("https://example.com/t/1");
    expect((await h.sessions.note({ transcript: "http://example.com/t/2" })).ok).toBe(true);
    const flagged = await h.sessions.note({ transcript: `https://example.com/?k=${AWS_SHAPED}` });
    expect(flagged.lines.join("\n")).toContain("aws_access_key");
    expect((await h.sessions.note({ transcript: "javascript:alert(1)" })).ok).toBe(false);
    expect(await url()).toBe("http://example.com/t/2");
  });
});

describe("session finish", () => {
  /** A refused finish: nothing pushed, the session open, the reasons recorded. Returns the printed text. */
  const refusedOpen = async (h: H & { it0: WorkItem }) => {
    const r = await h.sessions.finish({});
    const run = (await h.runs(h.it0.id, "interactive"))[0]!;
    expect([r.ok, h.broker.calls, run.status, h.files.files.has(h.it0.id), run.last_finish?.ok]).toEqual([false, [], "running", true, false]);
    return r.lines.join("\n");
  };

  it("each gate refuses when it fails: scope, size (limits unchanged), floor, tests; several reasons are listed together", async () => {
    let h = await started();
    h.sandbox.changedFiles = ["src/a/x.ts", "README.md"];
    expect(await refusedOpen(h)).toMatch(/`npm test` not run[\s\S]*scope: files outside allowed_paths: README\.md/);
    expect(ran(h.sandbox)).toEqual([]);
    h = await started();
    h.sandbox.numstat = "1501\t0\tsrc/a/x.ts\0";
    expect(await refusedOpen(h)).toContain("size: the diff changes 1501 lines (limit max_diff_lines = 1500) in 1 files (limit max_diff_files = 40)");
    h = await started();
    h.sandbox.exits["npm test"] = 1;
    expect(await refusedOpen(h)).toContain("tests: `npm test` exited 1");
    h = await started();
    h.sandbox.changedFiles = ["README.md"];
    h.sandbox.numstat = "3000\t0\tREADME.md\0";
    h.sandbox.status = " M src/a/x.ts\0";
    expect(await refusedOpen(h)).toMatch(/uncommitted changes[\s\S]*scope:[\s\S]*size:/);
  });

  it("a failed test command names its failing files and shows its output; only the reason is stored", async () => {
    let h = await started();
    h.sandbox.exits["npm test"] = 1;
    h.sandbox.stdouts["npm test"] = " FAIL  tests/a.test.ts > widget > renders\n FAIL  tests/b.test.ts > other\n FAIL  tests/a.test.ts > widget > again\nAssertionError: expected 1 to be 2\n";
    let out = await refusedOpen(h);
    // The files line comes before the refusal, the output after its reasons.
    expect(out).toMatch(/^failing test files: tests\/a\.test\.ts, tests\/b\.test\.ts\nfinish refused;[\s\S]*- tests: `npm test` exited 1\ntest output \(last lines\):\n {5}FAIL {2}tests\/a\.test\.ts > widget > renders[\s\S]*\n {4}AssertionError: expected 1 to be 2$/);
    expect((await h.runs(h.it0.id, "interactive"))[0]!.last_finish?.reasons).toEqual(["tests: `npm test` exited 1"]);

    h = await started();
    h.sandbox.exits["npm test"] = 1;
    h.sandbox.stdouts["npm test"] = "Error: Cannot find module 'x'\n";
    out = await refusedOpen(h);
    expect(out).not.toContain("failing test files");
    expect(out).toContain("    Error: Cannot find module 'x'");

    h = await started();
    h.sandbox.exits["npm test"] = 1;
    h.sandbox.stdouts["npm test"] = ` FAIL  tests/a.test.ts > leaks\nkey ${AWS_SHAPED}\n`;
    out = await refusedOpen(h);
    expect(out).toContain("did not pass the egress scan");
    expect(out).not.toContain(AWS_SHAPED);
    expect(out).not.toContain("failing test files");
  });

  const selecting: FactoryConfig = { ...config, repo: { ...config.repo, test_selection: { hubs: [], always: ["tests/architecture/"], full: ["package.json"] } } };
  // The import graph: one git grep (`path\0line` per line); tests/y.test.ts reaches another file.
  const GRAPH = 'tests/x.test.ts\0import { x } from "../src/a/x.js";\ntests/y.test.ts\0import { b } from "../src/b.js";\n';

  it("the test command runs on the files the diff reaches plus the always-run list, logged first; without repo.test_selection, whole", async () => {
    const log = recordingLog();
    const h = await started(["src/a/"], { config: selecting, log });
    h.sandbox.markers = GRAPH;
    expect((await h.sessions.finish({})).ok).toBe(true);
    expect(ran(h.sandbox)).toEqual(["npm test -- tests/x.test.ts tests/architecture/"]);
    const run = (await h.runs(h.it0.id, "interactive"))[0]!;
    expect(log.lines.filter((l) => l.msg.startsWith("test selection"))).toEqual([{
      level: "info", msg: "test selection: 2 files, 1 reaching the 1 changed files, plus 1 always-run: tests/x.test.ts tests/architecture/", fields: { work_item_id: h.it0.id, run_id: run.id },
    }]);
    expect(run.outcome).toMatchObject({ status: "succeeded", data: { test_selection: { full: false, files: ["tests/x.test.ts", "tests/architecture/"] } } });

    const whole = await started();
    whole.sandbox.markers = h.sandbox.markers;
    expect((await whole.sessions.finish({})).ok).toBe(true);
    expect(ran(whole.sandbox)).toEqual(["npm test"]);
  });

  it("a floor hit is refused with the paths and the required tier; the session stays open and no floor_blocked is written", async () => {
    const h = await started(["src/"]);
    h.sandbox.changedFiles = ["src/impl/broker/x.ts"];
    expect(await refusedOpen(h)).toContain("floor: src/impl/broker/x.ts need tier 4 (the item is tier 2)");
    expect((await h.store.listStateChanges(h.it0.id)).map((c) => c.reason)).not.toContain("floor_blocked");
    expect(await h.item(h.it0.id)).toMatchObject({ stage: "RUNNING", blocked_on: "none", tier: 2 });
  });

  it("stores the branch through the broker; outbound pushes it and opens the PR, then the item goes to REVIEW with a review run", async () => {
    const h = await started();
    await h.sessions.note({ text: "split the parser", tokens: 120 });
    expect((await h.sessions.finish({ tokens: 300 })).ok).toBe(true);
    const run = (await h.runs(h.it0.id, "interactive"))[0]!;
    const ctx = { run_id: run.id, work_item_id: h.it0.id, lease_token: 1 };
    // The session's only branch write is the store in the factory repo; it writes nothing to the forge (RFC 0015 M7).
    expect(h.broker.stores.map((c) => [c.name, c.ctx, c.args])).toEqual([[STORE_BRANCH, ctx, { workdir: "/wt/1", branch: `factory/${h.it0.id}`, base_ref: "main" }]]);
    expect(h.broker.calls).toEqual([]);
    // The item waits for the PR: a failed push holds it, and outbound's retry delivers both.
    h.forge.pushErrors = [new Error("network_unavailable: could not reach github.com")];
    await h.controller.tickRuns();
    expect(await h.item(h.it0.id)).toMatchObject({ stage: "RUNNING", blocked_on: "outbound", blocked_reason: "pr_pending" });
    h.clock.advance(h.cfg.retry_max_ms);
    await h.controller.tickOutbox();
    expect(h.broker.calls.map((c) => [c.name, c.ctx])).toEqual([["forge.push_branch", undefined], ["forge.push_branch", undefined], ["forge.open_change", undefined]]);
    expect(h.forge.prOpens[0]!.body).toMatch(/split the parser[\s\S]*Closes #1/);
    expect(h.sandbox.gitCalls.some((c) => /(^| )push( |$)/.test(c))).toBe(false); // no git push of its own
    // The gates in order: scope, then size and floor (one numstat), then the test command.
    const at = (p: string) => h.sandbox.gitCalls.findIndex((c) => c.startsWith(p));
    expect([at("diff --name-only -z --no-renames basesha...HEAD") >= 0, at("diff --numstat -z -M basesha...HEAD") > at("diff --name-only"), ran(h.sandbox)]).toEqual([true, true, ["npm test"]]);
    expect([run.status, h.files.files.size]).toEqual(["succeeded", 0]);
    for (let i = 0; i < 2; i++) await h.deliver(); // applied once
    expect(await h.item(h.it0.id)).toMatchObject({ stage: "REVIEW", change_ref: "42", token_cost: 300, pr_files: ["src/a/x.ts"] });
    expect((await h.runs(h.it0.id, "review")).map((x) => x.status)).toEqual(["queued"]);
    expect((await h.store.listStateChanges(h.it0.id)).map((c) => c.reason).slice(-2)).toEqual(["session_finished", "pr_delivered"]);
  });

  it("the PR outbound opened stores change_url from the open result", async () => {
    const h = await started();
    h.forge.prNumbers.set(`factory/${h.it0.id}`, 43);
    expect((await h.sessions.finish({ tokens: 300 })).ok).toBe(true);
    await h.deliver();
    expect(await h.item(h.it0.id)).toMatchObject({ stage: "REVIEW", change_ref: "43", change_url: h.forge.prRef(43).link });
  });

  it("finish again after a success, or after a refused store, creates no second PR and no second review run", async () => {
    const h = await started();
    h.broker.responses[STORE_BRANCH] = [{ ok: false, error_code: "push_failed", message: "rejected" }];
    expect((await h.sessions.finish({})).lines.join("\n")).toContain("push: push_failed: rejected");
    await h.deliver();
    expect((await h.item(h.it0.id)).stage).toBe("RUNNING");
    expect(h.broker.calls).toEqual([]);
    expect((await h.sessions.finish({})).ok).toBe(true);
    await h.deliver();
    expect((await h.sessions.finish({ id: h.it0.id })).ok).toBe(false);
    // The local record left behind by a crash between completion and its removal changes nothing either.
    const run = (await h.runs(h.it0.id, "interactive"))[0]!;
    await h.files.write({ work_item_id: h.it0.id, run_id: run.id, token: 1, branch: "b", folder: { id: "sbx1", workdir: "/wt/1", base_sha: "basesha" } });
    expect((await h.sessions.finish({})).ok).toBe(false);
    await h.deliver();
    expect(h.forge.pushes).toHaveLength(1);
    expect(h.forge.prOpens).toHaveLength(1);
    expect(await h.runs(h.it0.id, "review")).toHaveLength(1);
    expect((await h.item(h.it0.id)).stage).toBe("REVIEW");
  });
});
