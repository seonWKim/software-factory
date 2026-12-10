import { describe, expect, it } from "vitest";
import { DEPENDENCY_STATE_TTL_MS } from "../src/controller/units/coordination/coordination.unit.js";
import type { WorkItemId } from "../src/shared/types.js";
import { GitHubClient, GitHubError } from "../src/impl/github/github-client.js";
import { GitHubIssueSource } from "../src/impl/github/github-issue-source.js";
import type { GitHubCredentials } from "../src/interfaces/github-credentials.js";
import { alice } from "./helpers/fakes/config.js";
import { issue, system } from "./helpers/store.js";
import { setup } from "./helpers/coordination-setup.js";

/** GET answers by exact path (query and page dropped; only page 1 of a list has entries). Records every call. */
class FakeGitHub extends GitHubClient {
  calls: string[] = [];
  answers: Record<string, unknown> = {};
  /** Paths that answer with this HTTP status. */
  errors: Record<string, number> = {};
  constructor() {
    super({} as GitHubCredentials, "http://unused");
  }
  override async request<T>(method: string, path: string): Promise<T> {
    this.calls.push(`${method} ${path}`);
    if (method !== "GET") return {} as T;
    const [bare, query = ""] = path.split("?");
    const status = this.errors[bare!];
    if (status) throw new GitHubError(status, `GitHub GET ${bare} → ${status}`);
    const answer = this.answers[bare!];
    if (Array.isArray(answer) || answer === undefined) return (query.includes("page=1") || !query ? answer ?? [] : []) as T;
    return answer as T;
  }
}

describe("GitHub source: dependency links (fake GitHub client)", () => {
  const source = (client: FakeGitHub) => new GitHubIssueSource(client, { owner: "o", name: "r" }, "factory", "factory/", "main");

  it("a sub-issue link and a blocked-by link each give the same edge as a Depends on line", async () => {
    const client = new FakeGitHub();
    client.answers["/repos/o/r/issues/1"] = { body: "Depends on: #93" };
    client.answers["/repos/o/r/issues/2"] = { body: "" };
    client.answers["/repos/o/r/issues/2/sub_issues"] = [{ number: 93, repository_url: "https://api.github.com/repos/o/r" }];
    client.answers["/repos/o/r/issues/3"] = { body: null };
    client.answers["/repos/o/r/issues/3/dependencies/blocked_by"] = [{ number: 93 }];
    const gh = source(client);
    const f = await setup(gh);
    const ids = [await f.item(1), await f.item(2), await f.item(3)];
    client.answers["/repos/o/r/issues/93"] = { number: 93, state: "open" };
    await f.controller.tickCoordination();
    const edges = await Promise.all(ids.map((id) => f.store.listDependencyEdges({ work_item_id: id })));
    expect(edges.map((e) => e.map((x) => [x.depends_on, x.kind, x.state]))).toEqual([
      [["o/r#93", "depends_on", "open"]],
      [["o/r#93", "sub_issue", "open"]],
      [["o/r#93", "blocked_by", "open"]],
    ]);
    for (const id of ids) expect(await f.get(id)).toMatchObject({ blocked_on: "dependency", blocked_reason: "waiting for #93 to merge" });
    expect(await f.planned()).toEqual([]);
  });

  it("reads the issue, its sub-issues and its blocked-by links, each id once; a list that is off gives nothing", async () => {
    const client = new FakeGitHub();
    client.answers["/repos/o/r/issues/7"] = { body: "Depends on #8, other/repo#2\nDepends on: #7" };
    client.answers["/repos/o/r/issues/7/sub_issues"] = [{ number: 8 }, { number: 9, repository_url: "https://api.github.com/repos/x/y" }];
    client.answers["/repos/o/r/issues/7/dependencies/blocked_by"] = [{ number: 10 }];
    expect(await source(client).dependencyLinks(issue(7).source)).toEqual([
      { depends_on: "o/r#8", kind: "depends_on" },
      { depends_on: "other/repo#2", kind: "depends_on" },
      { depends_on: "x/y#9", kind: "sub_issue" },
      { depends_on: "o/r#10", kind: "blocked_by" },
    ]);
    expect(client.calls.every((c) => c.startsWith("GET "))).toBe(true);

    // Sub-issues or issue dependencies switched off for the repository (404): no links from that list.
    client.errors["/repos/o/r/issues/7/sub_issues"] = 404;
    client.errors["/repos/o/r/issues/7/dependencies/blocked_by"] = 410;
    expect((await source(client).dependencyLinks(issue(7).source)).map((l) => l.kind)).toEqual(["depends_on", "depends_on"]);
    // Any other error is not swallowed.
    client.errors["/repos/o/r/issues/7/sub_issues"] = 500;
    await expect(source(client).dependencyLinks(issue(7).source)).rejects.toThrow(/500/);
  });

  it("the state of an item outside the factory: open, merged (PR merged or issue completed), or closed unmerged", async () => {
    const client = new FakeGitHub();
    client.answers["/repos/o/r/issues/1"] = { number: 1, state: "open" };
    client.answers["/repos/o/r/issues/2"] = { number: 2, state: "closed", state_reason: "completed" };
    client.answers["/repos/o/r/issues/3"] = { number: 3, state: "closed", state_reason: "not_planned" };
    client.answers["/repos/x/y/issues/4"] = { number: 4, state: "closed", pull_request: { merged_at: "2026-11-01T00:00:00Z" } };
    client.answers["/repos/x/y/issues/5"] = { number: 5, state: "closed", pull_request: { merged_at: null } };
    const gh = source(client);
    expect(await Promise.all(["o/r#1", "o/r#2", "o/r#3", "x/y#4", "x/y#5"].map((d) => gh.dependencyState(d)))).toEqual([
      "open", "merged", "closed_unmerged", "merged", "closed_unmerged",
    ]);
  });
});

/** FakeGitHub whose closed-issue list is empty, so a poll delivers only the open issues in `open`. */
class PollingGitHub extends FakeGitHub {
  open: { number: number; title: string; body: string; user: { id: number; login: string; type: string }; updated_at: string }[] = [];
  override async request<T>(method: string, path: string): Promise<T> {
    const [bare, query = ""] = path.split("?");
    if (method === "GET" && bare === "/repos/o/r/issues") {
      this.calls.push(`${method} ${path}`);
      return (query.includes("state=open") && query.includes("page=1") ? this.open : []) as T;
    }
    return super.request<T>(method, path);
  }
  /** The link reads: an issue's body, its sub-issues, its blocked-by list. */
  linkReads(n?: number): string[] {
    const id = n === undefined ? "\\d+" : String(n);
    return this.calls.filter((c) => new RegExp(`^GET /repos/o/r/issues/${id}(/sub_issues|/dependencies/blocked_by)?(\\?|$)`).test(c));
  }
}

describe("dependency links re-read only when the issue changed (issue #254)", () => {
  const T0 = "2026-11-07T08:00:00Z";
  const T1 = "2026-11-07T09:00:00Z";
  const user = { id: 1, login: "alice", type: "User" };

  /** Ten issues taken in by a poll, each implementing with a queued implement run. */
  async function tenImplementing() {
    const client = new PollingGitHub();
    const gh = new GitHubIssueSource(client, { owner: "o", name: "r" }, "factory", "factory/", "main");
    const f = await setup(gh);
    const ns = Array.from({ length: 10 }, (_, i) => i + 1);
    client.open = ns.map((n) => ({ number: n, title: `t${n}`, body: "", user, updated_at: T0 }));
    for (const n of ns) client.answers[`/repos/o/r/issues/${n}`] = { body: "" };
    await f.controller.tickIntake();
    const ids: WorkItemId[] = [];
    for (const n of ns) {
      const it = (await f.store.getWorkItemBySource("github_issue", `o/r#${n}`))!;
      await f.store.transition({ id: it.id, expected_version: it.version, actor: system, reason: "x", patch: { stage: "RUNNING", tier: 2, allowed_paths: [`lib${n}/`] } });
      await f.store.transition({ id: it.id, expected_version: it.version + 1, actor: system, reason: "x", patch: {}, enqueue: { kind: "implement", idempotency_key: `${n}:implement` } });
      ids.push(it.id);
    }
    expect(client.linkReads(1)).toHaveLength(3);
    client.calls = [];
    return { ...f, client, ids };
  }

  it("with 10 queued implement items and no source changes, a poll makes no issue-body, sub_issues or blocked_by GET", async () => {
    const f = await tenImplementing();
    // The open-issue list since the cursor is inclusive, so it delivers all ten again, each with its unchanged time.
    await f.controller.tickIntake();
    await f.controller.tickCoordination();
    // And a poll that delivers nothing at all.
    f.client.open = [];
    await f.controller.tickIntake();
    await f.controller.tickCoordination();
    expect(f.client.calls.length).toBeGreaterThan(0);
    expect(f.client.linkReads()).toEqual([]);
    expect((await f.store.listRunsByStatus(["queued"], 100)).filter((r) => r.kind === "implement")).toHaveLength(10);
  });

  it("an issue that gained a Depends on line is held on the next poll, with one fresh read of its links and none of the others'", async () => {
    const f = await tenImplementing();
    f.client.open = f.client.open.map((i) => (i.number === 3 ? { ...i, body: "Depends on: #50", updated_at: T1 } : i));
    f.client.answers["/repos/o/r/issues/3"] = { body: "Depends on: #50" };
    f.client.answers["/repos/o/r/issues/50"] = { number: 50, state: "open" };
    await f.controller.tickIntake();
    await f.controller.tickCoordination();
    const three = f.ids[2]!;
    expect(await f.get(three)).toMatchObject({ blocked_on: "dependency", blocked_reason: "waiting for #50 to merge" });
    expect(f.client.linkReads(3)).toEqual([
      "GET /repos/o/r/issues/3",
      "GET /repos/o/r/issues/3/sub_issues?per_page=100&page=1",
      "GET /repos/o/r/issues/3/dependencies/blocked_by?per_page=100&page=1",
    ]);
    expect(f.client.linkReads().filter((c) => !/\/issues\/(3|50)(\/|\?|$)/.test(c))).toEqual([]);
    // The edge keeps the issue time it was read at; the item records it too.
    expect(await f.store.listDependencyEdges({ work_item_id: three })).toMatchObject([{ depends_on: "o/r#50", source_updated_at: "2026-11-07T09:00:00.000Z" }]);
    expect(await f.store.dependencyLinksReadAt(three)).toBe("2026-11-07T09:00:00.000Z");

    // The same time again (the next poll's inclusive boundary): no read.
    f.client.calls = [];
    await f.controller.tickIntake();
    await f.controller.tickCoordination();
    expect(f.client.linkReads(3)).toEqual([]);
  });

  it("a failed read of a changed issue's links marks them stale; a coordination pass 10 minutes later reads them once", async () => {
    const f = await tenImplementing();
    f.client.open = f.client.open.filter((i) => i.number === 4).map((i) => ({ ...i, updated_at: T1 }));
    f.client.errors["/repos/o/r/issues/4"] = 500;
    await f.controller.tickIntake();
    expect(await f.store.dependencyLinksReadAt(f.ids[3]!)).toBeNull();
    delete f.client.errors["/repos/o/r/issues/4"];
    f.client.answers["/repos/o/r/issues/4"] = { body: "Depends on: #51" };
    f.client.answers["/repos/o/r/issues/51"] = { number: 51, state: "open" };
    f.client.open = [];
    f.client.calls = [];
    // Not retried at once.
    await f.controller.tickCoordination();
    expect(f.client.linkReads(4)).toEqual([]);
    f.clock.advance(DEPENDENCY_STATE_TTL_MS);
    await f.controller.tickCoordination();
    await f.controller.tickCoordination();
    expect(f.client.linkReads(4)).toHaveLength(3);
    expect(await f.get(f.ids[3]!)).toMatchObject({ blocked_on: "dependency", blocked_reason: "waiting for #51 to merge" });
  });

  it("links that keep failing (a 403 outage) are read once per 10 minutes, not once per poll", async () => {
    const f = await tenImplementing();
    f.client.open = f.client.open.filter((i) => i.number === 4).map((i) => ({ ...i, updated_at: T1 }));
    f.client.errors["/repos/o/r/issues/4"] = 403;
    await f.controller.tickIntake();
    expect(f.client.linkReads(4)).toHaveLength(1);
    f.client.open = [];
    f.client.calls = [];
    for (let i = 0; i < 9; i++) {
      await f.controller.tickCoordination();
      f.clock.advance(60_000);
    }
    expect(f.client.linkReads(4)).toEqual([]);
    f.clock.advance(DEPENDENCY_STATE_TTL_MS);
    await f.controller.tickCoordination();
    await f.controller.tickCoordination();
    expect(f.client.linkReads(4)).toEqual(["GET /repos/o/r/issues/4"]);
    expect(await f.store.dependencyLinksReadAt(f.ids[3]!)).toBeNull();
    expect(await f.get(f.ids[3]!)).toMatchObject({ blocked_on: "none" });
  });

  it("an untracked dependency's state is read from the forge at most once per 10 minutes", async () => {
    const client = new FakeGitHub();
    client.answers["/repos/o/r/issues/1"] = { body: "Depends on other/repo#5" };
    client.answers["/repos/other/repo/issues/5"] = { number: 5, state: "open" };
    const f = await setup(new GitHubIssueSource(client, { owner: "o", name: "r" }, "factory", "factory/", "main"));
    const a = await f.item(1);
    const stateReads = () => client.calls.filter((c) => c === "GET /repos/other/repo/issues/5").length;
    for (let i = 0; i < 10; i++) {
      await f.controller.tickCoordination();
      f.clock.advance(59_000);
    }
    expect(stateReads()).toBe(1);
    client.answers["/repos/other/repo/issues/5"] = { number: 5, state: "closed", state_reason: "completed" };
    f.clock.advance(DEPENDENCY_STATE_TTL_MS);
    await f.controller.tickCoordination();
    expect(stateReads()).toBe(2);
    expect((await f.get(a)).blocked_on).toBe("none");
  });
});

describe("dependency reads from the forge only when the source changed (design §5, 2026-11-07)", () => {
  const source = (client: FakeGitHub) => new GitHubIssueSource(client, { owner: "o", name: "r" }, "factory", "factory/", "main");
  /** Ten queued implement items, each depending on #93, an issue outside the factory; delivered once by intake. */
  async function tenQueued() {
    const client = new FakeGitHub();
    for (let n = 1; n <= 10; n++) client.answers[`/repos/o/r/issues/${n}`] = { body: "Depends on: #93" };
    client.answers["/repos/o/r/issues/93"] = { number: 93, state: "open" };
    const f = await setup(source(client));
    const ids: WorkItemId[] = [];
    for (let n = 1; n <= 10; n++) ids.push(await f.item(n));
    return { ...f, client, ids };
  }
  const reads = (client: FakeGitHub) => client.calls.filter((c) => c.startsWith("GET "));

  it("with ten queued items and nothing changed, a second poll makes no forge read; the outside state is read once", async () => {
    const f = await tenQueued();
    // Intake read each issue's links once.
    expect(reads(f.client).filter((c) => /\/issues\/\d+$/.test(c))).toHaveLength(10);
    f.client.calls = [];
    await f.controller.tickCoordination();
    // The stored edges apply: no issue body, sub_issues or blocked_by read; #93's state once for all ten. (The
    // other reads are the hold comments' and status labels' own, made once when each item is held.)
    expect(reads(f.client).filter((c) => /\/issues\/\d+(\/sub_issues|\/dependencies\/blocked_by)?$/.test(c)))
      .toEqual(["GET /repos/o/r/issues/93"]);
    for (const id of f.ids) expect(await f.get(id)).toMatchObject({ blocked_on: "dependency", blocked_reason: "waiting for #93 to merge" });
    f.client.calls = [];
    f.clock.advance(30_000);
    await f.controller.tickCoordination();
    expect(reads(f.client)).toEqual([]);
  });

  it("an edited issue (a new Depends on line) is read on its next delivery, and the next pass applies it", async () => {
    const f = await tenQueued();
    await f.controller.tickCoordination();
    f.client.answers["/repos/o/r/issues/94"] = { number: 94, state: "open" };
    f.client.answers["/repos/o/r/issues/1"] = { body: "Depends on: #93\nDepends on: #94" };
    f.client.calls = [];
    // The poll delivers it with an updated_at past the time its links were read at.
    const updated_at = new Date(f.clock.now().getTime() + 60_000).toISOString();
    await f.controller.handleEvent({ kind: "item_requested", source: issue(1).source, requester: alice, title: "t", body: "", updated_at });
    expect(reads(f.client).filter((c) => /\/issues\/1(\/|$)/.test(c))).toHaveLength(3);
    await f.controller.tickCoordination();
    expect((await f.get(f.ids[0]!)).blocked_reason).toBe("waiting for #93 and #94 to merge");
    expect(reads(f.client).filter((c) => /\/issues\/([2-9]|10)(\/|$)/.test(c))).toEqual([]);
  });

  it("a forge outage stops no coordination: stored edges apply, and the failed read is not retried every poll", async () => {
    const f = await tenQueued();
    for (let n = 1; n <= 95; n++) f.client.errors[`/repos/o/r/issues/${n}`] = 403;
    f.clock.advance(11 * 60_000);
    f.client.calls = [];
    await f.controller.tickCoordination();
    for (const id of f.ids) expect(await f.get(id)).toMatchObject({ blocked_on: "dependency", blocked_reason: "waiting for #93 to merge" });
    expect(reads(f.client).length).toBeGreaterThan(0);
    f.client.calls = [];
    f.clock.advance(30_000);
    await f.controller.tickCoordination();
    expect(reads(f.client)).toEqual([]);
  });
});
