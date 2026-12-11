import { statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTarget } from "../src/core/session.js";
import type { Run, UserId, WorkItemId } from "../src/shared/types.js";
import { NoKeepAwake } from "../src/impl/awake/no-keep-awake.js";
import { STORE_BRANCH } from "../src/shared/tool-broker.js";
import { FileSessionFiles, githubIssues, parseSessionArgs, runSession } from "../src/session-cmd.js";
import { issueRef, silent, waitFor } from "./helpers/fakes/config.js";
import { tempDir } from "./helpers/temp-dir.js";
import { SPEC_TEXT, harness } from "./helpers/harness.js";

describe("session flow and CLI", () => {
  it("start (issue with no item, --spec, --transcript), finish: REVIEW with a review run queued", async () => {
    const h = await harness();
    expect((await h.start("7", { spec: SPEC_TEXT, transcript: "https://example.com/t" })).ok).toBe(true);
    const it0 = (await h.store.getWorkItemBySource("github_issue", issueRef(7).id))!;
    expect((await h.sessions.finish({ id: it0.id, tokens: 1000 })).ok).toBe(true);
    await h.deliver();
    expect(await h.item(it0.id)).toMatchObject({ stage: "REVIEW", change_ref: "42", token_cost: 1000 });
    expect((await h.runs(it0.id)).map((x) => [x.kind, x.status])).toEqual([["triage", "cancelled"], ["interactive", "succeeded"], ["review", "queued"]]);
    expect((await h.runs(it0.id, "interactive"))[0]).toMatchObject({ actor_id: "github:1", transcript_url: "https://example.com/t" });
  });

  it("parses every command and flag; --tokens takes a whole number of 0 or more", () => {
    expect(["12", "#12", "wi_abc1", "foo"].map(parseTarget)).toEqual([{ kind: "issue", number: 12 }, { kind: "issue", number: 12 }, { kind: "item", id: "wi_abc1" }, null]);
    expect(parseSessionArgs(["start", "12", "--spec", "s.json", "--transcript", "https://x/t", "--as", "alice"]))
      .toEqual({ cmd: "start", target: "12", spec: "s.json", transcript: "https://x/t", as: "alice" });
    expect(parseSessionArgs(["status", "wi_abc"])).toEqual({ cmd: "status", id: "wi_abc" });
    expect(parseSessionArgs(["note", "tried", "it", "--tokens", "40"])).toEqual({ cmd: "note", text: "tried it", tokens: 40 });
    expect(parseSessionArgs(["note", "wi_abc", "--transcript", "https://x/t"])).toEqual({ cmd: "note", id: "wi_abc", transcript: "https://x/t" });
    expect(parseSessionArgs(["finish", "--tokens", "0"])).toEqual({ cmd: "finish", tokens: 0 });
    expect(parseSessionArgs(["abandon", "wi_abc", "--tokens", "9"])).toEqual({ cmd: "abandon", id: "wi_abc", tokens: 9 });
    expect(parseSessionArgs(["release", "wi_abc"])).toEqual({ cmd: "release", id: "wi_abc" }); // the session.release capability's verb
    expect(parseSessionArgs(["release", "wi_abc", "--tokens", "9"])).toHaveProperty("error");
    for (const t of ["-1", "1.5", "x"]) expect(parseSessionArgs(["finish", "--tokens", t])).toEqual({ error: "--tokens takes a whole number of 0 or more" });
    for (const bad of [["finish", "--spec", "x"], ["start"], ["note"], ["push"], ["finish", "--wait"]]) expect(parseSessionArgs(bad)).toHaveProperty("error");
    expect(parseSessionArgs(["start", "wi_abc", "--spec", "s.json", "--wait"])).toEqual({ cmd: "start", target: "wi_abc", spec: "s.json", wait: true });
  });

  it("keeps open sessions as owner-only files under the sessions folder", async () => {
    const dir = join(tempDir("sf-sessions-"), "sessions");
    const files = new FileSessionFiles(dir);
    const f = { work_item_id: "wi_a1" as WorkItemId, run_id: "run_1" as Run["id"], token: 1, branch: "factory/wi_a1", folder: { id: "s", workdir: "/w", base_sha: null } };
    await files.write(f);
    expect([await files.read(f.work_item_id), await files.list(), statSync(join(dir, "wi_a1.json")).mode & 0o777]).toEqual([f, [f], 0o600]);
    await files.remove(f.work_item_id);
    expect([await files.list(), await files.read("../x" as WorkItemId)]).toEqual([[], null]);
  });

  it("runSession with --as maps the login to the GitHub account, keeps the lease until stopped, and finishes through the broker's store", async () => {
    const h = await harness();
    const it0 = await h.running(1);
    const replies: Record<string, unknown> = {
      "/users/alice": { id: 1 }, "/repos/o/r/issues/3": { title: "T", body: null, html_url: "https://github.com/o/r/issues/3", user: { id: 9 } },
      "/repos/o/r/issues/4": { title: "PR", user: { id: 9 }, pull_request: {} },
    };
    const github = { request: async <T>(_m: string, path: string): Promise<T> => (path in replies ? (replies[path] as T) : Promise.reject(new Error("404"))) };
    const printed: string[] = [];
    const stop = new AbortController();
    const identity = { user: "github:2" as UserId, from: "cli_user" as const };
    const deps = { sessions: h.sessions, identity, githubSource: true, github, readSpec: async () => SPEC_TEXT, print: (l: string) => printed.push(l), stop: stop.signal, awake: new NoKeepAwake(), log: silent };
    const started = runSession(deps, { cmd: "start", target: it0.id, as: "alice" });
    await waitFor(async () => (await h.runs(it0.id, "interactive")).length === 1, "session start");
    expect(printed).toContain("run folder: /wt/1");
    stop.abort();
    expect(await started).toBe(0);
    expect(printed.at(-1)).toMatch(/stopped keeping the lease/);
    expect(await runSession({ ...deps, stop: new AbortController().signal }, { cmd: "finish" })).toBe(0);
    expect([h.broker.stores.map((c) => c.name), h.broker.calls]).toEqual([[STORE_BRANCH], []]);
    expect(await runSession(deps, { cmd: "start", target: "1", as: "nobody" })).toBe(1);
    const issues = githubIssues(github, { owner: "o", name: "r" });
    expect(await issues.issue(3)).toEqual({ source: { type: "github_issue", id: "o/r#3", link: "https://github.com/o/r/issues/3" }, title: "T", body: "", author: { provider: "github", subject: "9" } });
    expect([await issues.issue(4), await issues.issue(5)]).toEqual([null, null]);
  });

  it("runSession with no --as and the GitHub source off starts as the CLI identity with no GitHub call", async () => {
    const h = await harness();
    const it0 = await h.running(1);
    let calls = 0;
    const github = { request: async <T>(): Promise<T> => (calls++, Promise.reject(new Error("network_unavailable"))) };
    const stop = new AbortController();
    const deps = {
      sessions: h.sessions, identity: { user: "github:1" as UserId, from: "cli_user" as const }, githubSource: false, github,
      readSpec: async () => SPEC_TEXT, print: () => {}, stop: stop.signal, awake: new NoKeepAwake(), log: silent,
    };
    const started = runSession(deps, { cmd: "start", target: it0.id });
    await waitFor(async () => (await h.runs(it0.id, "interactive")).length === 1, "session start");
    stop.abort();
    expect(await started).toBe(0);
    expect([(await h.runs(it0.id, "interactive"))[0]!.actor_id, calls]).toEqual(["github:1", 0]);
  });
});
