import { describe, expect, it } from "vitest";
import type { UserId, WorkItemId } from "../src/shared/types.js";
import { DEFAULT_COORDINATION } from "../src/core/coordination.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { type SqlDriver } from "../src/state/index.js";
import { ProjectRefused, localDate } from "../src/core/tasks.js";
import { type NewTask } from "../src/shared/stores/tasks.js";
import { claimNext } from "./helpers/bus-claim.js";
import { newStore, issue, system, w1, w2 } from "./helpers/store.js";

const LEASE = 60_000;

describe.each([{ name: "sqlite", make: newStore }])("FactoryStore contract: $name", ({ name, make: makeBackend }) => {
  const make = makeBackend;
  // Plain tasks (design 02-tasks): updateTask, deleteTask and addSubTask take plain arguments, so the CLI, chat and a
  // later HTTP route call the same methods; each write is conditional and a refusal writes nothing.
  describe("plain tasks: edit, delete and sub-tasks", () => {
    const by = "local:dev@example.com" as UserId;
    const plain = (id: string, over: Partial<NewTask> = {}): NewTask => ({
      id, title: id, list: null, priority: null, due: null, due_time: null, recurrence: null, created_by: by, ...over,
    });
    const rows = (store: { db: SqlDriver }) => store.db.all("SELECT * FROM controller_tasks ORDER BY id");

    it("updateTask changes only the named fields, resolves today with the Clock and is safe to repeat", async () => {
      const { store } = await make(new FakeClock("2026-11-11T12:00:00.000Z"));
      const before = await store.addTask(plain("tk_a", { title: "pay rent", list: "home", priority: 2, due: { date: "2026-12-01" }, due_time: "08:30" }));
      const r = await store.updateTask("tk_a", { priority: 1, due: { days_from_today: 1 } });
      expect(r).toEqual({ ok: true, task: { ...before, priority: 1, due_date: localDate(new Date("2026-11-11T12:00:00.000Z"), 1) } });
      expect(await store.updateTask("tk_a", { priority: 1, due: { days_from_today: 1 } })).toEqual(r);
      expect(await store.updateTask("tk_a", { title: "pay the rent" })).toMatchObject({ ok: true, task: { title: "pay the rent", list: "home", priority: 1 } });
    });

    it("updateTask refuses an unknown task, a done task and a recurrence with no due date, writing nothing", async () => {
      const { store } = await make();
      await store.addTask(plain("tk_a"));
      await store.addTask(plain("tk_b"));
      await store.completeTask("tk_b");
      const before = await rows(store);
      expect(await store.updateTask("tk_nope", { priority: 1 })).toEqual({ ok: false, reason: "not_found" });
      expect(await store.updateTask("tk_b", { priority: 1 })).toEqual({ ok: false, reason: "done" });
      expect(await store.updateTask("tk_a", { recurrence: "week" })).toEqual({ ok: false, reason: "needs_due_date", recurrence: "week" });
      expect(await rows(store)).toEqual(before);
    });

    it("updateTask with a time alone on an undated task makes it due today, as quick-add does", async () => {
      const { store } = await make(new FakeClock("2026-11-11T12:00:00.000Z"));
      await store.addTask(plain("tk_a"));
      expect(await store.updateTask("tk_a", { due_time: "09:00" })).toMatchObject({
        ok: true, task: { due_date: localDate(new Date("2026-11-11T12:00:00.000Z")), due_time: "09:00" },
      });
    });

    it("addSubTask stores parent_task_id, keeps parent_id null, is idempotent on the ID and goes one level deep", async () => {
      const { store } = await make();
      await store.addTask(plain("tk_p"));
      const r = await store.addSubTask("tk_p", plain("tk_s"));
      expect(r).toMatchObject({ ok: true, task: { id: "tk_s", parent_task_id: "tk_p", parent_id: null } });
      expect(await store.addSubTask("tk_p", plain("tk_s", { title: "other" }))).toEqual(r);
      const before = await rows(store);
      expect(await store.addSubTask("tk_s", plain("tk_x"))).toEqual({ ok: false, reason: "nested" });
      expect(await store.addSubTask("tk_nope", plain("tk_y"))).toEqual({ ok: false, reason: "not_found" });
      expect(await rows(store)).toEqual(before);
      expect((await store.addTask(plain("tk_q"))).parent_task_id).toBeNull();
    });

    it("completing a parent or a sub-task completes only that task", async () => {
      const { store } = await make();
      await store.addTask(plain("tk_p"));
      await store.addSubTask("tk_p", plain("tk_s1"));
      await store.addSubTask("tk_p", plain("tk_s2"));
      await store.completeTask("tk_s1");
      expect((await store.getTask("tk_p"))!.done_at).toBeNull();
      await store.completeTask("tk_p");
      expect((await store.getTask("tk_s2"))!.done_at).toBeNull();
    });

    it("deleteTask hard-deletes; a second delete is not_found and writes nothing", async () => {
      const { store } = await make();
      const t = await store.addTask(plain("tk_a"));
      await store.addTask(plain("tk_b"));
      expect(await store.deleteTask("tk_a")).toEqual({ ok: true, task: t, detached: [], deleted: [] });
      const after = await rows(store);
      expect(after.map((r) => r.id)).toEqual(["tk_b"]);
      expect(await store.deleteTask("tk_a")).toEqual({ ok: false, reason: "not_found" });
      expect(await rows(store)).toEqual(after);
    });

    it("deleteTask refuses while open sub-tasks remain, naming them; with only done ones it detaches them", async () => {
      const { store } = await make();
      await store.addTask(plain("tk_p"));
      await store.addSubTask("tk_p", plain("tk_s1"));
      await store.addSubTask("tk_p", plain("tk_s2"));
      await store.completeTask("tk_s1");
      const before = await rows(store);
      const refused = await store.deleteTask("tk_p");
      expect(refused).toMatchObject({ ok: false, reason: "open_sub_tasks" });
      expect(refused.ok === false && refused.reason === "open_sub_tasks" ? refused.sub_tasks.map((s) => s.id) : null).toEqual(["tk_s2"]);
      expect(await rows(store)).toEqual(before);
      await store.completeTask("tk_s2");
      const done = await rows(store);
      const r = await store.deleteTask("tk_p");
      expect(r.ok && r.detached.map((s) => [s.id, s.parent_task_id])).toEqual([["tk_s1", null], ["tk_s2", null]]);
      expect(await rows(store)).toEqual(done.filter((x) => x.id !== "tk_p").map((x) => ({ ...x, parent_task_id: null })));
    });

    it("deleteTask with with_sub_tasks deletes the parent and every sub-task, open and done, with their project links, in one write", async () => {
      const { store } = await make();
      await store.createProject({ id: "pj_home", name: "Home", created_by: by });
      await store.addTask(plain("tk_p"));
      await store.addSubTask("tk_p", plain("tk_s1", { projects: ["home"] }));
      await store.addSubTask("tk_p", plain("tk_s2"));
      await store.addTask(plain("tk_other"));
      await store.completeTask("tk_s1");
      const { item } = await store.createWorkItem(issue(9101), system);
      await store.linkTask("tk_p", item.id);
      await store.linkTask("tk_s2", item.id);
      const r = await store.deleteTask("tk_p", { with_sub_tasks: true });
      expect(await store.getWorkItem(item.id)).toEqual(item);
      expect(r).toMatchObject({ ok: true, task: { id: "tk_p" }, detached: [] });
      expect(r.ok && r.deleted.map((s) => s.id)).toEqual(["tk_s1", "tk_s2"]);
      expect((await rows(store)).map((x) => x.id)).toEqual(["tk_other"]);
      expect(await store.listTaskProjectSlugs(["tk_s1"])).toEqual({});
      expect(await store.deleteTask("tk_p", { with_sub_tasks: true })).toEqual({ ok: false, reason: "not_found" });
    });

    it("deleteTask with with_sub_tasks on a task with none deletes it alone; with_sub_tasks false refuses as a plain delete", async () => {
      const { store } = await make();
      await store.addTask(plain("tk_a"));
      await store.addTask(plain("tk_p"));
      await store.addSubTask("tk_p", plain("tk_s"));
      expect(await store.deleteTask("tk_a", { with_sub_tasks: true })).toMatchObject({ ok: true, detached: [], deleted: [] });
      const before = await rows(store);
      expect(await store.deleteTask("tk_p", { with_sub_tasks: false })).toMatchObject({ ok: false, reason: "open_sub_tasks" });
      expect(await rows(store)).toEqual(before);
    });

    it("countOpenSubTasks counts each parent's open sub-tasks over every stored task, leaving out done ones and parents with none", async () => {
      const { store } = await make();
      await store.addTask(plain("tk_p"));
      await store.addTask(plain("tk_q"));
      await store.addTask(plain("tk_r"));
      await store.addSubTask("tk_p", plain("tk_p1"));
      await store.addSubTask("tk_p", plain("tk_p2"));
      await store.addSubTask("tk_q", plain("tk_q1"));
      await store.completeTask("tk_q1");
      const counts = await store.countOpenSubTasks();
      expect(counts.tk_p).toBe(2);
      expect(counts.tk_q).toBeUndefined();
      expect(counts.tk_r).toBeUndefined();
    });
  });

  // Interactive sessions (design §5, 2026-11-01): the actor, transcript and token fields are run columns (migration
  // 18 on both backends); notes and the last finish live in the run's input.
  describe("interactive sessions", () => {
    const person = { kind: "user" as const, id: "github:5" as UserId };
    const seed = async (store: FactoryStore, n: number, paths: string[]) => {
      const { item } = await store.createWorkItem(issue(n), system, { enqueue: { kind: "triage", idempotency_key: `t${n}` } });
      const r = await store.transition({ id: item.id, expected_version: 1, actor: system, reason: "seed", patch: { allowed_paths: paths } });
      if (!r.ok) throw new Error(r.reason);
      return r.item;
    };
    /** max_cost 1: one shared ordinary file (1.0) holds, as every shared path did before the cost rule (2026-11-21). */
    const STRICT = { ...DEFAULT_COORDINATION, max_cost: 1 };
    const start = (store: FactoryStore, it: { id: WorkItemId; version: number }, coordination?: typeof STRICT) => store.startSession({
      id: it.id, expected_version: it.version, actor: person, patch: { stage: "RUNNING" }, reason: "session_started", detail: { spec_source: "owner" },
      owner: "session:h:1", lease_ms: LEASE, transcript_url: "https://example.com/t", ...(coordination ? { coordination } : {}),
    });

    it("startSession writes one running interactive run and the transition and cancels queued triage; other runs read the fields as null", async () => {
      const { store, clock } = await make();
      const it0 = await seed(store, 1, ["src/a/"]);
      expect((await store.listRuns(it0.id))[0]).toMatchObject({ actor_id: null, transcript_url: null, session_tokens: null, session_notes: [], last_finish: null });
      const r = await start(store, it0);
      if (!r.ok) throw new Error(r.reason);
      expect(r.run).toMatchObject({ kind: "interactive", status: "running", attempt: 1, actor_id: "github:5", transcript_url: "https://example.com/t", lease: { owner: "session:h:1", token: 1 } });
      expect(r.state_change).toMatchObject({ reason: "session_started", actor: person, detail: { spec_source: "owner", run_id: r.run.id } });
      expect([r.item.stage, r.cancelled.length]).toEqual(["RUNNING", 1]);
      expect((await store.listRuns(it0.id)).map((x) => [x.kind, x.status])).toEqual([["triage", "cancelled"], ["interactive", "running"]]);
      expect((await store.listRunsByKind("interactive", ["running"])).map((x) => x.id)).toEqual([r.run.id]);
      // Refused with nothing written: stale version, open session, implement-type run, overlap with another item's session.
      expect(await start(store, { id: it0.id, version: it0.version })).toMatchObject({ ok: false, reason: "version_conflict" });
      expect(await start(store, r.item)).toMatchObject({ ok: false, reason: "session_open", run_id: r.run.id });
      const it1 = await seed(store, 2, ["src/b/"]);
      const q = await store.transition({ id: it1.id, expected_version: it1.version, actor: system, reason: "x", patch: {}, enqueue: { kind: "implement", idempotency_key: "i2" } });
      if (!q.ok) throw new Error(q.reason);
      // A queued implement-type run is taken over in the same transaction, with the takeover outcome (no attempt).
      const t = await start(store, q.item);
      if (!t.ok) throw new Error(t.reason);
      expect(t.taken_over).toEqual([q.enqueued!.id]);
      expect(t.state_change.detail).toMatchObject({ taken_over: q.enqueued!.id, run_id: t.run.id });
      expect(await store.getRun(q.enqueued!.id)).toMatchObject({ status: "cancelled", outcome: { status: "failed", error_code: "interactive_takeover", infra: false } });
      // A running implement-type run refuses, and the item's queued runs stay queued.
      const it3 = await seed(store, 4, ["src/c/"]);
      const w = await store.transition({ id: it3.id, expected_version: it3.version, actor: system, reason: "x", patch: { stage: "RUNNING" }, enqueue: { kind: "implement", idempotency_key: "i4" } });
      if (!w.ok) throw new Error(w.reason);
      expect((await claimNext(store, clock, w1, ["implement"]))?.id).toBe(w.enqueued!.id);
      const u = await store.transition({ id: it3.id, expected_version: w.item.version, actor: system, reason: "x", patch: {}, enqueue: { kind: "update", idempotency_key: "u4" } });
      if (!u.ok) throw new Error(u.reason);
      expect(await start(store, u.item)).toMatchObject({ ok: false, reason: "implement_run", run_id: w.enqueued!.id });
      expect((await store.getRun(u.enqueued!.id))!.status).toBe("queued");
      const it2 = await seed(store, 3, ["src/a/x.ts"]);
      const before = JSON.stringify([await store.listRuns(it2.id), await store.listStateChanges(it2.id)]);
      expect(await start(store, it2, STRICT)).toMatchObject({ ok: false, reason: "overlap", work_item_id: it0.id, paths: ["src/a/x.ts"], cost: 1, max_cost: 1 });
      expect(JSON.stringify([await store.listRuns(it2.id), await store.listStateChanges(it2.id)])).toBe(before);
      // At the default max_cost (2.5) one shared ordinary file (1.0) does not refuse.
      expect(await start(store, it2)).toMatchObject({ ok: true });
    });

    it("updateSession writes notes, tokens, transcript and the last finish only while the lease is held", async () => {
      const { store } = await make();
      const r = await start(store, await seed(store, 1, ["src/a/"]));
      if (!r.ok) throw new Error(r.reason);
      await store.updateSession(r.run.id, 1, { note: "first" });
      const u = await store.updateSession(r.run.id, 1, { note: "second", tokens: 120, transcript_url: "https://example.com/u", last_finish: { ok: false, reasons: ["tests"], pr_number: null } });
      if (!u.ok) throw new Error(u.reason);
      expect(u.run).toMatchObject({ session_tokens: 120, transcript_url: "https://example.com/u", last_finish: { ok: false, reasons: ["tests"], pr_number: null } });
      expect(u.run.session_notes.map((n) => n.text)).toEqual(["first", "second"]);
      expect(await store.updateSession(r.run.id, 2, { tokens: 1 })).toEqual({ ok: false, reason: "lease_lost" });
      await store.completeRun(r.run.id, 1, { status: "failed", error_code: "abandoned", detail: "", infra: false });
      expect(await store.updateSession(r.run.id, 1, { tokens: 1 })).toEqual({ ok: false, reason: "lease_lost" });
      expect((await store.getRun(r.run.id))!.session_tokens).toBe(120);
    });

    it("claims never take a session or an implement run overlapping it; the reaper fails an expired session with session_lost", async () => {
      const { store, clock } = await make();
      const s = await start(store, await seed(store, 1, ["src/a/"]));
      if (!s.ok) throw new Error(s.reason);
      const it1 = await seed(store, 2, ["src/a/y.ts"]);
      await store.transition({ id: it1.id, expected_version: it1.version, actor: system, reason: "x", patch: { stage: "RUNNING" }, enqueue: { kind: "implement", idempotency_key: "i2" } });
      expect(await claimNext(store, clock, w1, ["interactive", "implement", "update"], { coordination: STRICT })).toBeNull();
      clock.advance(LEASE + 1);
      expect(await store.expireLeases(5)).toEqual([s.run.id]);
      expect(await store.getRun(s.run.id)).toMatchObject({ status: "failed", lease: null, outcome: { status: "failed", error_code: "session_lost" } });
      // The session start opened the run's one attempt record; the reaper closed it with the run's code.
      expect((await store.listRunAttempts(s.item.id)).map((a) => [a.attempt, a.status, a.error_code, a.failure_class])).toEqual([
        [1, "failed", "session_lost", "task"],
      ]);
      expect((await claimNext(store, clock, w1, ["implement"]))?.work_item_id).toBe(it1.id);
    });

    it("a session start and a claim next to an open session use the workers' cost: mechanical paths and unnamed shared indexes never hold, a hotspot does", async () => {
      const { store, clock } = await make();
      const plan = async (n: number, files: string[], allowed = files) => {
        const it = await seed(store, n, allowed);
        const r = await store.transition({ id: it.id, expected_version: it.version, actor: system, reason: "x", patch: { files_to_change: files } });
        if (!r.ok) throw new Error(r.reason);
        return r.item;
      };
      // Two plans on different pages' text, both allowed the shared indexes (covering folders), sharing two design topics (mechanical, 0.5).
      const shared = ["docs/design/", "docs/design.md", "web/src/i18n/"];
      const s = await start(store, await plan(1, ["web/src/views/tasks.tsx", "web/src/i18n/en/tasks.ts", "docs/design/04-triage.md", "docs/design/history/04-triage.md"], [...shared, "web/src/views/tasks.tsx"]));
      if (!s.ok) throw new Error(s.reason);
      const page = await plan(2, ["web/src/views/rules.tsx", "web/src/i18n/en/rules.ts", "docs/design/04-triage.md", "docs/design/history/04-triage.md"], [...shared, "web/src/views/rules.tsx"]);
      expect(await start(store, page)).toMatchObject({ ok: true });
      // A queued implement run of a third plan sharing the same design topics is claimed next to both sessions.
      const third = await plan(3, ["src/a.ts", "docs/design/04-triage.md"]);
      const q = await store.transition({ id: third.id, expected_version: third.version, actor: system, reason: "x", patch: { stage: "RUNNING" }, enqueue: { kind: "implement", idempotency_key: "i3" } });
      if (!q.ok) throw new Error(q.reason);
      expect((await claimNext(store, clock, w1, ["implement"]))?.work_item_id).toBe(third.id);
      // A plan that names a hotspot another running item names (3.0) is refused, naming the cost.
      const hot = await plan(4, ["src/worker/x.ts"]);
      await plan(5, ["src/worker/x.ts"]).then((it) => start(store, it));
      expect(await start(store, hot)).toMatchObject({ ok: false, reason: "overlap", paths: ["src/worker/x.ts"], cost: 3, max_cost: 2.5 });
    });

    // A waiting `session start --wait` reserves its NEW item (design 05-interactive-sessions, 2026-11-21).
    describe("reservations", () => {
      const HOURS_2 = 2 * 60 * 60 * 1000;
      const reserve = (store: FactoryStore, id: WorkItemId, owner = "session:h:1") => store.reserveItem({ id, owner, ttl_ms: HOURS_2 });
      const claimTriage = (store: FactoryStore, clock: FakeClock, worker = w1) => claimNext(store, clock, worker, ["triage"]);

      it("while a reservation holds no worker claims the item's queued triage run; other items' runs still claim", async () => {
        const { store, clock } = await make();
        const it0 = await seed(store, 1, ["src/a/"]);
        const r = await reserve(store, it0.id);
        expect(r).toMatchObject({ ok: true, reservation: { work_item_id: it0.id, owner: "session:h:1" } });
        for (const worker of [w1, w2]) expect(await claimTriage(store, clock, worker)).toBeNull();
        const other = await seed(store, 2, ["src/b/"]);
        expect((await claimTriage(store, clock, w2))?.work_item_id).toBe(other.id);
        expect((await store.listRuns(it0.id)).map((x) => x.status)).toEqual(["queued"]);
        expect(await store.getReservation(it0.id)).toEqual(r.ok ? r.reservation : null);
      });

      it("a reservation older than 2 hours ends: the claim deletes it and triage claims the item", async () => {
        const { store, clock } = await make();
        const it0 = await seed(store, 1, ["src/a/"]);
        await reserve(store, it0.id);
        clock.advance(HOURS_2 - 1);
        expect(await claimTriage(store, clock)).toBeNull();
        clock.advance(1);
        expect((await claimTriage(store, clock))?.work_item_id).toBe(it0.id);
        expect(await store.getReservation(it0.id)).toBeNull();
        expect(await store.releaseReservation(it0.id, "session:h:1")).toBe(false);
      });

      it("only the owner starts a session on a reserved item; the start ends the reservation; another owner is refused naming it", async () => {
        const { store } = await make();
        const it0 = await seed(store, 1, ["src/a/"]);
        const r = await reserve(store, it0.id);
        if (!r.ok) throw new Error(r.reason);
        expect(await reserve(store, it0.id, "session:h:2")).toEqual({ ok: false, reason: "reserved", reservation: r.reservation });
        expect(await reserve(store, it0.id)).toEqual(r); // the owner's own: kept as it is, not renewed
        const before = JSON.stringify(await store.listRuns(it0.id));
        const other = await store.startSession({
          id: it0.id, expected_version: it0.version, actor: person, patch: { stage: "RUNNING" }, reason: "session_started", detail: {}, owner: "session:h:2", lease_ms: LEASE, transcript_url: null,
        });
        expect(other).toEqual({ ok: false, reason: "reserved", reservation: r.reservation });
        expect(JSON.stringify(await store.listRuns(it0.id))).toBe(before);
        expect(await store.releaseReservation(it0.id, "session:h:2")).toBe(false);
        const s = await start(store, it0); // owner session:h:1
        expect(s).toMatchObject({ ok: true });
        expect(await store.getReservation(it0.id)).toBeNull();
      });

      it("a release leaves no reservation; only a NEW item nothing blocks is reserved", async () => {
        const { store, clock } = await make();
        const it0 = await seed(store, 1, ["src/a/"]);
        await reserve(store, it0.id);
        expect(await store.releaseReservation(it0.id, "session:h:1")).toBe(true);
        expect(await store.getReservation(it0.id)).toBeNull();
        expect((await claimTriage(store, clock))?.work_item_id).toBe(it0.id);
        const running = await seed(store, 2, ["src/b/"]);
        const t = await store.transition({ id: running.id, expected_version: running.version, actor: system, reason: "x", patch: { stage: "RUNNING" } });
        if (!t.ok) throw new Error(t.reason);
        expect(await reserve(store, running.id)).toEqual({ ok: false, reason: "not_new" });
        expect(await reserve(store, "wi_none" as WorkItemId)).toEqual({ ok: false, reason: "not_found" });
      });
    });
  });

  // Task projects: create, rename, archive, restore, membership, delete and listTaskProjects take plain arguments and
  // are conditional writes, so a repeat changes nothing more (phase 1); task writes link `+slug` projects (phase 2).
  describe("task projects", () => {
    const by = "local:dev@example.com" as UserId;
    const task = (id: string): NewTask => ({ id, title: id, list: null, priority: null, due: null, due_time: null, recurrence: null, created_by: by });
    const links = (store: { db: SqlDriver }) => store.db.all("SELECT task_id, project_id FROM controller_task_projects ORDER BY project_id, task_id");
    const slugs = (ps: readonly { slug: string }[]) => ps.map((p) => p.slug);

    it("createProject stores the cleaned name, its slug and the Clock's time, and answers a repeated ID as stored", async () => {
      const { store } = await make(new FakeClock("2026-11-14T09:00:00.000Z"));
      const r = await store.createProject({ id: "pj_a", name: "  Home   repairs ", created_by: by });
      const project = { id: "pj_a", slug: "home-repairs", name: "Home repairs", created_by: by, created_at: "2026-11-14T09:00:00.000Z", archived_at: null, base_folder: null };
      expect(r).toEqual({ ok: true, project });
      expect(await store.createProject({ id: "pj_a", name: "Something else", created_by: by })).toEqual({ ok: true, project });
      expect(await store.getProject("pj_a")).toEqual(project);
      expect(await store.getProject("pj_nope")).toBeNull();
    });

    it("createProject refuses a bad name and a taken slug, writing nothing", async () => {
      const { store } = await make();
      const held = await store.createProject({ id: "pj_a", name: "Home repairs", created_by: by });
      expect(await store.createProject({ id: "pj_b", name: "   ", created_by: by })).toMatchObject({ ok: false, reason: "invalid_name" });
      expect(await store.createProject({ id: "pj_b", name: "HOME  Repairs!", created_by: by })).toEqual({
        ok: false, reason: "slug_taken", project: held.ok ? held.project : null,
      });
      expect(await store.getProject("pj_b")).toBeNull();
      expect(slugs(await store.listProjects("active"))).toEqual(["home-repairs"]);
    });

    it("renameProject changes the name and slug, refuses a bad name, a taken slug and an unknown project", async () => {
      const { store } = await make();
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_b", name: "Work", created_by: by });
      const r = await store.renameProject("pj_a", "Home repairs");
      expect(r).toMatchObject({ ok: true, project: { id: "pj_a", name: "Home repairs", slug: "home-repairs" } });
      expect(await store.renameProject("pj_a", "Home repairs")).toEqual(r);
      expect(await store.renameProject("pj_a", "home REPAIRS")).toMatchObject({ ok: true, project: { name: "home REPAIRS", slug: "home-repairs" } });
      expect(await store.renameProject("pj_a", "work")).toMatchObject({ ok: false, reason: "slug_taken", project: { id: "pj_b" } });
      expect(await store.renameProject("pj_a", "\n")).toMatchObject({ ok: false, reason: "invalid_name" });
      expect(await store.renameProject("pj_nope", "Fine")).toEqual({ ok: false, reason: "not_found" });
      expect(await store.getProject("pj_a")).toMatchObject({ name: "home REPAIRS", slug: "home-repairs" });
    });

    it("listProjects lists active projects by slug, and archived ones apart", async () => {
      const { store } = await make();
      for (const [id, name] of [["pj_1", "Zebra"], ["pj_2", "apple"], ["pj_3", "Mango"]] as const) await store.createProject({ id, name, created_by: by });
      expect(slugs(await store.listProjects("active"))).toEqual(["apple", "mango", "zebra"]);
      expect(await store.listProjects("archived")).toEqual([]);
    });

    it("archive hides a project from listings but keeps its links; restore brings it back with the same links", async () => {
      const { store, clock } = await make(new FakeClock("2026-11-14T09:00:00.000Z"));
      await store.addTask(task("tk_a"));
      await store.addTask(task("tk_b"));
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_b", name: "Work", created_by: by });
      await store.addTaskToProject("pj_a", "tk_a");
      await store.addTaskToProject("pj_a", "tk_b");
      await store.addTaskToProject("pj_b", "tk_a");
      const linked = await links(store);

      clock.advance(1000);
      const archived = await store.archiveProject("pj_a");
      expect(archived).toMatchObject({ ok: true, changed: true, project: { id: "pj_a", archived_at: "2026-11-14T09:00:01.000Z" } });
      clock.advance(1000);
      expect(await store.archiveProject("pj_a")).toEqual({ ...archived, changed: false });
      expect(slugs(await store.listProjects("active"))).toEqual(["work"]);
      expect(slugs(await store.listProjects("archived"))).toEqual(["home"]);
      expect(slugs(await store.listTaskProjects("tk_a"))).toEqual(["work"]);
      expect(await store.listTaskProjects("tk_b")).toEqual([]);
      expect(await links(store)).toEqual(linked);

      const restored = await store.restoreProject("pj_a");
      expect(restored).toMatchObject({ ok: true, changed: true, project: { id: "pj_a", archived_at: null } });
      expect(await store.restoreProject("pj_a")).toEqual({ ...restored, changed: false });
      expect(slugs(await store.listProjects("active"))).toEqual(["home", "work"]);
      expect(slugs(await store.listTaskProjects("tk_a"))).toEqual(["home", "work"]);
      expect(slugs(await store.listTaskProjects("tk_b"))).toEqual(["home"]);
      expect(await links(store)).toEqual(linked);
      expect(await store.archiveProject("pj_nope")).toEqual({ ok: false, reason: "not_found" });
      expect(await store.restoreProject("pj_nope")).toEqual({ ok: false, reason: "not_found" });
    });

    it("setProjectFolder stores the folder on an active project and refuses an unknown or archived one, writing nothing", async () => {
      const { store } = await make();
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_b", name: "Work", created_by: by });
      expect(await store.setProjectFolder("pj_a", "/srv/home")).toMatchObject({ ok: true, project: { id: "pj_a", base_folder: "/srv/home" } });
      expect(await store.setProjectFolder("pj_a", "/srv/home")).toMatchObject({ ok: true, project: { base_folder: "/srv/home" } });
      expect(await store.getProject("pj_a")).toMatchObject({ base_folder: "/srv/home" });
      expect(await store.getProject("pj_b")).toMatchObject({ base_folder: null });
      expect(await store.setProjectFolder("pj_nope", "/srv/x")).toEqual({ ok: false, reason: "not_found" });
      await store.archiveProject("pj_b");
      expect(await store.setProjectFolder("pj_b", "/srv/work")).toEqual({ ok: false, reason: "archived" });
      expect(await store.getProject("pj_b")).toMatchObject({ base_folder: null });
      expect(await store.getProjectBySlug("home")).toMatchObject({ base_folder: "/srv/home" });
    });

    it("addTaskToProject links once, refuses an unknown task or project and an archived project; removeTaskFromProject unlinks once", async () => {
      const { store } = await make();
      await store.addTask(task("tk_a"));
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_old", name: "Old", created_by: by });
      await store.archiveProject("pj_old");
      expect(await store.addTaskToProject("pj_a", "tk_a")).toEqual({ ok: true, changed: true });
      expect(await store.addTaskToProject("pj_a", "tk_a")).toEqual({ ok: true, changed: false });
      expect(await store.addTaskToProject("pj_nope", "tk_a")).toEqual({ ok: false, reason: "project_not_found" });
      expect(await store.addTaskToProject("pj_a", "tk_nope")).toEqual({ ok: false, reason: "task_not_found" });
      expect(await store.addTaskToProject("pj_old", "tk_a")).toEqual({ ok: false, reason: "archived" });
      expect(await links(store)).toEqual([{ task_id: "tk_a", project_id: "pj_a" }]);
      expect(slugs(await store.listTaskProjects("tk_a"))).toEqual(["home"]);

      expect(await store.removeTaskFromProject("pj_a", "tk_a")).toBe(true);
      expect(await store.removeTaskFromProject("pj_a", "tk_a")).toBe(false);
      expect(await links(store)).toEqual([]);
      expect(await store.listTaskProjects("tk_a")).toEqual([]);
    });

    it("moveTaskToProject takes the task out of one project and into another in one write; a repeat changes nothing more", async () => {
      const { store } = await make(new FakeClock("2026-11-15T09:00:00.000Z"));
      await store.addTask(task("tk_a"));
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_b", name: "Work", created_by: by });
      await store.createProject({ id: "pj_c", name: "Side", created_by: by });
      await store.addTaskToProject("pj_a", "tk_a");
      await store.addTaskToProject("pj_c", "tk_a");
      expect(await store.moveTaskToProject("tk_a", "pj_a", "pj_b")).toEqual({ ok: true, changed: true });
      expect(await links(store)).toEqual([{ task_id: "tk_a", project_id: "pj_b" }, { task_id: "tk_a", project_id: "pj_c" }]);
      expect((await store.db.all("SELECT added_at FROM controller_task_projects WHERE project_id = 'pj_b'"))[0]).toEqual({ added_at: "2026-11-15T09:00:00.000Z" });
      expect(await store.moveTaskToProject("tk_a", "pj_a", "pj_b")).toEqual({ ok: true, changed: false });
      expect(await links(store)).toEqual([{ task_id: "tk_a", project_id: "pj_b" }, { task_id: "tk_a", project_id: "pj_c" }]);
      // Into a project it is in already: the source link goes, the target link stays as it was.
      expect(await store.moveTaskToProject("tk_a", "pj_c", "pj_b")).toEqual({ ok: true, changed: true });
      expect(await links(store)).toEqual([{ task_id: "tk_a", project_id: "pj_b" }]);
      expect(await store.moveTaskToProject("tk_a", "pj_b", "pj_b")).toEqual({ ok: true, changed: false });
      expect(await links(store)).toEqual([{ task_id: "tk_a", project_id: "pj_b" }]);
    });

    it("moveTaskToProject refuses an unknown task, an unlinked source, an unknown or archived target, writing nothing", async () => {
      const { store } = await make();
      await store.addTask(task("tk_a"));
      await store.addTask(task("tk_b"));
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_b", name: "Work", created_by: by });
      await store.createProject({ id: "pj_old", name: "Old", created_by: by });
      await store.archiveProject("pj_old");
      await store.addTaskToProject("pj_a", "tk_a");
      const before = await links(store);
      expect(await store.moveTaskToProject("tk_nope", "pj_a", "pj_b")).toEqual({ ok: false, reason: "task_not_found" });
      expect(await store.moveTaskToProject("tk_b", "pj_a", "pj_b")).toEqual({ ok: false, reason: "not_linked" });
      expect(await store.moveTaskToProject("tk_a", "pj_nope", "pj_b")).toEqual({ ok: false, reason: "not_linked" });
      expect(await store.moveTaskToProject("tk_a", "pj_a", "pj_nope")).toEqual({ ok: false, reason: "project_not_found" });
      expect(await store.moveTaskToProject("tk_a", "pj_a", "pj_old")).toEqual({ ok: false, reason: "archived" });
      expect(await links(store)).toEqual(before);
    });

    it("deleteProject removes the project and its links only, leaving the tasks and other projects' links as they were", async () => {
      const { store } = await make();
      await store.addTask(task("tk_a"));
      await store.addTask(task("tk_b"));
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_b", name: "Work", created_by: by });
      await store.addTaskToProject("pj_a", "tk_a");
      await store.addTaskToProject("pj_a", "tk_b");
      await store.addTaskToProject("pj_b", "tk_a");
      const tasksBefore = await store.db.all("SELECT * FROM controller_tasks ORDER BY id");

      const r = await store.deleteProject("pj_a");
      expect(r).toMatchObject({ ok: true, project: { id: "pj_a", slug: "home" }, unlinked: ["tk_a", "tk_b"] });
      expect(await store.deleteProject("pj_a")).toEqual({ ok: false, reason: "not_found" });
      expect(await store.getProject("pj_a")).toBeNull();
      expect(await links(store)).toEqual([{ task_id: "tk_a", project_id: "pj_b" }]);
      expect(await store.db.all("SELECT * FROM controller_tasks ORDER BY id")).toEqual(tasksBefore);
      // The slug is free again.
      expect(await store.createProject({ id: "pj_c", name: "Home", created_by: by })).toMatchObject({ ok: true, project: { id: "pj_c" } });
    });

    it("deleteTask drops the task's project links and leaves the projects", async () => {
      const { store } = await make();
      await store.addTask(task("tk_a"));
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.addTaskToProject("pj_a", "tk_a");
      expect(await store.deleteTask("tk_a")).toMatchObject({ ok: true });
      expect(await links(store)).toEqual([]);
      expect(await store.listTaskProjects("tk_a")).toEqual([]);
      expect(await store.getProject("pj_a")).toMatchObject({ id: "pj_a" });
    });

    // Phase 2: addTask, addSubTask and updateTask take the `+slug` projects and link in their own transaction.
    it("addTask with projects links the task to each in the same write; a resend links nothing more", async () => {
      const { store } = await make();
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_b", name: "Work", created_by: by });
      await store.addTask({ ...task("tk_a"), projects: ["work", "home", "home"] });
      await store.addTask({ ...task("tk_a"), projects: ["work", "home"] });
      expect(await links(store)).toEqual([{ task_id: "tk_a", project_id: "pj_a" }, { task_id: "tk_a", project_id: "pj_b" }]);
      expect(await store.listTaskProjectSlugs(["tk_a", "tk_none"])).toEqual({ tk_a: ["home", "work"] });
    });

    it("addTask and addSubTask with an unknown or archived project throw the refusal and store no task and no link", async () => {
      const { store } = await make();
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_old", name: "Old", created_by: by });
      await store.archiveProject("pj_old");
      await expect(store.addTask({ ...task("tk_a"), projects: ["home", "nope"] })).rejects.toThrow('no project "nope"');
      await expect(store.addTask({ ...task("tk_a"), projects: ["home", "old"] })).rejects.toThrow('project "old" is archived; restore it first');
      await expect(store.addTask({ ...task("tk_a"), projects: ["old"] })).rejects.toBeInstanceOf(ProjectRefused);
      expect(await store.db.all("SELECT id FROM controller_tasks")).toEqual([]);
      expect(await links(store)).toEqual([]);
      await store.addTask(task("tk_p"));
      await expect(store.addSubTask("tk_p", { ...task("tk_s"), projects: ["nope"] })).rejects.toThrow('no project "nope"');
      expect(await store.getTask("tk_s")).toBeNull();
      expect(await store.addSubTask("tk_p", { ...task("tk_s"), projects: ["home"] })).toMatchObject({ ok: true });
      expect(await links(store)).toEqual([{ task_id: "tk_s", project_id: "pj_a" }]);
    });

    it("updateTask with projects adds links with the edit; a refusal leaves the row and its links as they were", async () => {
      const { store } = await make();
      await store.createProject({ id: "pj_a", name: "Home", created_by: by });
      await store.createProject({ id: "pj_old", name: "Old", created_by: by });
      await store.archiveProject("pj_old");
      await store.addTask({ ...task("tk_a"), projects: ["home"] });
      const before = await store.db.all("SELECT * FROM controller_tasks");
      await expect(store.updateTask("tk_a", { title: "renamed", projects: ["nope"] })).rejects.toThrow('no project "nope"');
      await expect(store.updateTask("tk_a", { title: "renamed", projects: ["old"] })).rejects.toThrow('project "old" is archived; restore it first');
      expect(await store.db.all("SELECT * FROM controller_tasks")).toEqual(before);
      expect(await links(store)).toEqual([{ task_id: "tk_a", project_id: "pj_a" }]);
      await store.createProject({ id: "pj_b", name: "Work", created_by: by });
      expect(await store.updateTask("tk_a", { title: "renamed", projects: ["work", "home"] })).toMatchObject({ ok: true, task: { title: "renamed" } });
      expect(await store.listTaskProjectSlugs(["tk_a"])).toEqual({ tk_a: ["home", "work"] });
      // An archived project's link is kept but not listed.
      await store.archiveProject("pj_b");
      expect(await store.listTaskProjectSlugs(["tk_a"])).toEqual({ tk_a: ["home"] });
    });

    it("getProjectBySlug finds an active or archived project by its slug", async () => {
      const { store } = await make();
      await store.createProject({ id: "pj_a", name: "Home Repairs", created_by: by });
      await store.archiveProject("pj_a");
      expect(await store.getProjectBySlug("home-repairs")).toMatchObject({ id: "pj_a", archived_at: expect.any(String) });
      expect(await store.getProjectBySlug("home")).toBeNull();
    });
  });
});
