// Plain tasks (design 02-tasks, issue #606): the store methods of TaskStore over `controller_tasks`, kept out of
// sql-factory-store.ts so that file stays within its line budget. Every write is conditional on the row's current
// state (absent for an insert, done_at unset for a completion or an edit), so applying one twice changes nothing more.
// No CLI or chat logic: the methods take plain arguments, so an HTTP route can call them too.

import { applyTaskEdit, dueDate, nextDueDate, reminderDays, reminderDue } from "../../../core/tasks.js";
import { type AddSubTaskResult, type CompleteTaskResult, type DeleteTaskResult, type DoneTasks, type DoneWindow, type NewTask, type Recurrence, type ReopenTaskResult, type SetTaskBodyResult, type Task, type TaskEdit, type TaskPriority, type TaskTime, type UpdateTaskResult } from "../../../shared/stores/tasks.js";
import type { NewNotice } from "../../../shared/stores/notifications.js";
import type { Timestamp, UserId, WorkItem, WorkItemId } from "../../../shared/types.js";
import type { Row, SqlDriver, SqlExecutor } from "../../../state/index.js";
import { recordNotice } from "./notices.js";
import { linkTaskProjects, unlinkTask } from "./projects.js";
import { newId } from "./rows.js";

const COLUMNS =
  "id, title, list, priority, due_date, due_time, recurrence, created_by, created_at, done_at, parent_id, work_item_id, parent_task_id, duration_minutes, reminded_at, body";
/** What a read selects: the written columns and `link_note`, which only followReplacement writes. */
const READ = `${COLUMNS}, link_note`;

const text = (v: unknown): string | null => (v == null ? null : String(v));

/**
 * A stored task as the store reads it: a Task, and `link_note` (design 02-tasks-build), `Moved from wi_…` on a task that
 * followed its rejected item's replacement, else null; GET /api/v1/tasks returns it with each row.
 */
type StoredTask = Task & { link_note: string | null };

function rowToTask(r: Row): StoredTask {
  return {
    link_note: text(r.link_note),
    id: String(r.id), title: String(r.title), list: text(r.list), priority: r.priority == null ? null : (Number(r.priority) as TaskPriority),
    due_date: text(r.due_date), due_time: text(r.due_time), recurrence: text(r.recurrence) as Recurrence | null,
    created_by: String(r.created_by) as UserId, created_at: String(r.created_at) as Timestamp, done_at: text(r.done_at) as Timestamp | null,
    parent_id: text(r.parent_id), work_item_id: text(r.work_item_id) as WorkItemId | null, parent_task_id: text(r.parent_task_id),
    duration_minutes: r.duration_minutes == null ? null : Number(r.duration_minutes), reminded_at: text(r.reminded_at) as Timestamp | null,
    body: text(r.body),
  };
}

async function select(db: SqlExecutor, column: "id" | "parent_id", value: string): Promise<Task | null> {
  const [row] = await db.all(`SELECT ${READ} FROM controller_tasks WHERE ${column} = ?`, [value]);
  return row ? rowToTask(row) : null;
}

/** Inserts `t` unless a row has its ID (or, for an occurrence, its parent); false when it inserted nothing. */
async function insert(db: SqlDriver, tx: SqlExecutor, t: Task): Promise<boolean> {
  try {
    await tx.run(`INSERT INTO controller_tasks (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      t.id, t.title, t.list, t.priority, t.due_date, t.due_time, t.recurrence, t.created_by, t.created_at, t.done_at, t.parent_id, t.work_item_id,
      t.parent_task_id, t.duration_minutes, t.reminded_at, t.body,
    ]);
    return true;
  } catch (err) {
    if (db.isDuplicateKey(err)) return false;
    throw err;
  }
}

/** The row a new task gets; today and tomorrow resolve against `now`, the store's injected Clock. */
function newRow(t: NewTask, now: Date, parent_task_id: string | null): Task {
  return {
    id: t.id, title: t.title, list: t.list, priority: t.priority, due_date: t.due === null ? null : dueDate(t.due, now), due_time: t.due_time,
    recurrence: t.recurrence, created_by: t.created_by, created_at: now.toISOString() as Timestamp, done_at: null, parent_id: null,
    work_item_id: null, parent_task_id, duration_minutes: t.duration_minutes ?? null, reminded_at: null, body: t.body ?? null,
  };
}

/** In `tx`: inserts the new row and, when it inserted it, its project links (a resend finds them stored). */
async function insertNew(db: SqlDriver, tx: SqlExecutor, t: NewTask, now: Date, parent_task_id: string | null): Promise<void> {
  if (await insert(db, tx, newRow(t, now, parent_task_id))) await linkTaskProjects(tx, t.id, t.projects ?? [], now.toISOString() as Timestamp);
}

export async function addTask(db: SqlDriver, t: NewTask, now: Date): Promise<Task> {
  return db.transaction(async (tx) => {
    await insertNew(db, tx, t, now, null);
    return (await select(tx, "id", t.id))!;
  });
}

/** One level: refused under a sub-task. A stored ID is answered as stored, so a resend inserts nothing. */
export async function addSubTask(db: SqlDriver, parent_task_id: string, t: NewTask, now: Date): Promise<AddSubTaskResult> {
  return db.transaction(async (tx) => {
    const stored = await select(tx, "id", t.id);
    if (stored !== null) return { ok: true, task: stored } as const;
    const parent = await select(tx, "id", parent_task_id);
    if (parent === null) return { ok: false, reason: "not_found" } as const;
    if (parent.parent_task_id !== null) return { ok: false, reason: "nested" } as const;
    await insertNew(db, tx, t, now, parent_task_id);
    return { ok: true, task: (await select(tx, "id", t.id))! } as const;
  });
}

/** Writes the edited fields and adds the named project links where the task is still open; the same edit again writes the same values. */
export async function updateTask(db: SqlDriver, id: string, edit: TaskEdit, now: Date): Promise<UpdateTaskResult> {
  return db.transaction(async (tx) => {
    const task = await select(tx, "id", id);
    if (task === null) return { ok: false, reason: "not_found" } as const;
    if (task.done_at !== null) return { ok: false, reason: "done" } as const;
    const next = applyTaskEdit(task, edit, now);
    if ("refused" in next) return { ok: false, reason: next.refused, recurrence: next.recurrence } as const;
    await tx.run(
      `UPDATE controller_tasks SET title = ?, list = ?, priority = ?, due_date = ?, due_time = ?, recurrence = ?, duration_minutes = ?, reminded_at = ?
        WHERE id = ? AND done_at IS NULL`,
      [next.title, next.list, next.priority, next.due_date, next.due_time, next.recurrence, next.duration_minutes, next.reminded_at, id],
    );
    await linkTaskProjects(tx, id, edit.projects ?? [], now.toISOString() as Timestamp);
    return { ok: true, task: (await select(tx, "id", id))! } as const;
  });
}

/** Writes the description where the task is still open; the same description again writes the same value. */
export async function setTaskBody(db: SqlDriver, id: string, body: string | null): Promise<SetTaskBodyResult> {
  return db.transaction(async (tx) => {
    const task = await select(tx, "id", id);
    if (task === null) return { ok: false, reason: "not_found" } as const;
    if (task.done_at !== null) return { ok: false, reason: "done" } as const;
    await tx.run("UPDATE controller_tasks SET body = ? WHERE id = ? AND done_at IS NULL", [body, id]);
    return { ok: true, task: (await select(tx, "id", id))! } as const;
  });
}

/**
 * In one transaction: refused while a sub-task is open, unless `with_sub_tasks`, which deletes every sub-task (open and
 * done) and its project links with it; else detaches the done ones. Then drops its project links and deletes the row.
 */
export async function deleteTask(db: SqlDriver, id: string, opts: { with_sub_tasks?: boolean } = {}): Promise<DeleteTaskResult> {
  return db.transaction(async (tx) => {
    const task = await select(tx, "id", id);
    if (task === null) return { ok: false, reason: "not_found" } as const;
    const subs = (await tx.all(`SELECT ${READ} FROM controller_tasks WHERE parent_task_id = ? ORDER BY id`, [id])).map(rowToTask);
    if (opts.with_sub_tasks === true) {
      for (const s of subs) {
        await unlinkTask(tx, s.id);
        await tx.run("DELETE FROM controller_tasks WHERE id = ?", [s.id]);
      }
    } else {
      const open = subs.filter((s) => s.done_at === null);
      if (open.length > 0) return { ok: false, reason: "open_sub_tasks", sub_tasks: open } as const;
      if (subs.length > 0) await tx.run("UPDATE controller_tasks SET parent_task_id = NULL WHERE parent_task_id = ? AND done_at IS NOT NULL", [id]);
    }
    await unlinkTask(tx, id);
    await tx.run("DELETE FROM controller_tasks WHERE id = ?", [id]);
    return opts.with_sub_tasks === true
      ? ({ ok: true, task, detached: [], deleted: subs } as const)
      : ({ ok: true, task, detached: subs.map((s) => ({ ...s, parent_task_id: null })), deleted: [] } as const);
  });
}

/** Read-only: each task's number of open sub-tasks, over every stored task; a task with none is left out. */
export async function countOpenSubTasks(db: SqlDriver): Promise<Record<string, number>> {
  const rows = await db.all("SELECT parent_task_id, COUNT(*) AS n FROM controller_tasks WHERE parent_task_id IS NOT NULL AND done_at IS NULL GROUP BY parent_task_id");
  return Object.fromEntries(rows.map((r) => [String(r.parent_task_id), Number(r.n)]));
}

export async function listTasks(db: SqlDriver, limit: number): Promise<Task[]> {
  const rows = await db.all(`SELECT ${READ} FROM controller_tasks WHERE done_at IS NULL ORDER BY created_at, id LIMIT ?`, [limit]);
  return rows.map(rowToTask);
}

/** Read-only: the window's done tasks, most recently done first, and whether one was done before it. */
export async function listDoneTasks(db: SqlDriver, w: DoneWindow): Promise<DoneTasks> {
  const [upper, args] = w.before === null ? ["", [w.from]] : [" AND done_at < ?", [w.from, w.before]];
  const rows = await db.all(`SELECT ${READ} FROM controller_tasks WHERE done_at >= ?${upper} ORDER BY done_at DESC, id DESC`, args);
  const older = await db.all("SELECT id FROM controller_tasks WHERE done_at < ? LIMIT 1", [w.from]);
  return { tasks: rows.map(rowToTask), older: older.length > 0 };
}

/** In `tx`: completeTask's conditional completion and, for a recurring task, its one next occurrence (unlinked). */
async function complete(db: SqlDriver, tx: SqlExecutor, id: string, now: Timestamp): Promise<CompleteTaskResult> {
  const task = await select(tx, "id", id);
  if (task === null) return { ok: false, reason: "not_found" } as const;
  const completed = (await tx.run("UPDATE controller_tasks SET done_at = ? WHERE id = ? AND done_at IS NULL", [now, id])) === 1;
  if (completed && task.recurrence !== null && task.due_date !== null) {
    await insert(db, tx, {
      ...task, id: newId("tk"), due_date: nextDueDate(task.due_date, task.recurrence), created_at: now, done_at: null, parent_id: id, work_item_id: null,
      reminded_at: null,
    });
  }
  return { ok: true, task: (await select(tx, "id", id))!, completed, next: await select(tx, "parent_id", id) } as const;
}

export async function completeTask(db: SqlDriver, id: string, now: Timestamp): Promise<CompleteTaskResult> {
  return db.transaction((tx) => complete(db, tx, id, now));
}

/**
 * In one transaction: done_at back to NULL where it is set, after deleting the recurring task's next occurrence (its
 * sub-tasks moved under this task, the same series) while that one is open; a done next occurrence refuses it, writing
 * nothing. A second reopen finds the task open and writes nothing.
 */
export async function reopenTask(db: SqlDriver, id: string): Promise<ReopenTaskResult> {
  return db.transaction(async (tx) => {
    const task = await select(tx, "id", id);
    if (task === null) return { ok: false, reason: "not_found" } as const;
    if (task.done_at === null) return { ok: true, task, reopened: false, removed_next: null } as const;
    const next = await select(tx, "parent_id", id);
    if (next !== null && next.done_at !== null) return { ok: false, reason: "next_done", next } as const;
    if (next !== null) {
      await tx.run("UPDATE controller_tasks SET parent_task_id = ? WHERE parent_task_id = ?", [id, next.id]);
      await tx.run("DELETE FROM controller_tasks WHERE id = ? AND done_at IS NULL", [next.id]);
    }
    const reopened = (await tx.run("UPDATE controller_tasks SET done_at = NULL WHERE id = ? AND done_at IS NOT NULL", [id])) === 1;
    return { ok: true, task: (await select(tx, "id", id))!, reopened, removed_next: next?.id ?? null } as const;
  });
}

/** Read-only: the open, timed, unreminded tasks of the lookback's days, then those whose time has come (reminderDue). */
export async function listDueReminders(db: SqlDriver, now: Date): Promise<Task[]> {
  const { from, to } = reminderDays(now);
  const rows = await db.all(
    `SELECT ${READ} FROM controller_tasks WHERE done_at IS NULL AND reminded_at IS NULL AND due_time IS NOT NULL AND due_date >= ? AND due_date <= ?
      ORDER BY due_date, due_time, id`,
    [from, to],
  );
  return rows.map(rowToTask).filter((t) => reminderDue(t, now));
}

/**
 * The sent-marker's conditional write, then the notice, in one transaction: a second pass, another replica, a done,
 * deleted or moved task changes no row, so stores no notice either.
 */
export async function remindTask(db: SqlDriver, id: string, at: TaskTime, notice: NewNotice): Promise<boolean> {
  return db.transaction(async (tx) => {
    const marked = await tx.run(
      "UPDATE controller_tasks SET reminded_at = ? WHERE id = ? AND done_at IS NULL AND reminded_at IS NULL AND due_date = ? AND due_time = ?",
      [notice.created_at, id, at.due_date, at.due_time],
    );
    if (marked !== 1) return false;
    // A task moved back to a time it was reminded at already has that notice: it is not stored twice.
    await recordNotice(db, notice, tx);
    return true;
  });
}

export function getTask(db: SqlDriver, id: string): Promise<Task | null> {
  return select(db, "id", id);
}

/** The task IDs with the prefix, read as the key range [prefix, prefix with its last character raised), as findWorkItemIds does. */
export async function findTaskIds(db: SqlDriver, prefix: string): Promise<string[]> {
  if (prefix === "") return [];
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return (await db.all("SELECT id FROM controller_tasks WHERE id >= ? AND id < ? ORDER BY id", [prefix, end])).map((r) => r.id as string);
}

/** Sets the link only where none is stored, so a retry or a second build changes nothing. */
export async function linkTask(db: SqlDriver, id: string, work_item_id: WorkItemId): Promise<Task | null> {
  await db.run("UPDATE controller_tasks SET work_item_id = ? WHERE id = ? AND work_item_id IS NULL", [work_item_id, id]);
  return select(db, "id", id);
}

/**
 * In `tx`: completes each open task linked to the item, as completeTask does each. The store's close transition calls it
 * in the item's own transaction when the item closes as completed (design 02-tasks), so a completed item never leaves its
 * task open; a second call finds none open.
 */
export async function completeLinkedTasks(db: SqlDriver, tx: SqlExecutor, work_item_id: WorkItemId, now: Timestamp): Promise<Task[]> {
  const open = await tx.all("SELECT id FROM controller_tasks WHERE work_item_id = ? AND done_at IS NULL ORDER BY id", [work_item_id]);
  const closed: Task[] = [];
  for (const { id } of open) {
    const r = await complete(db, tx, String(id), now);
    if (r.ok && r.completed) closed.push(r.task);
  }
  return closed;
}

/** A `wi_` id as a reject reason names it: the full id or a short prefix of it (`wi_149faba7`). */
const NAMED_ITEM = /\bwi_[A-Za-z0-9]{6,}\b/g;

/**
 * The item `reason` names as the replacement of closed item `id`: the first `wi_` id in it that matches exactly one
 * stored item (the full id, else a unique prefix) other than `id`; null when it names none.
 */
async function namedReplacement(tx: SqlExecutor, id: WorkItemId, reason: string | null): Promise<string | null> {
  for (const [named] of (reason ?? "").matchAll(NAMED_ITEM)) {
    const [exact] = await tx.all("SELECT id FROM controller_work_items WHERE id = ?", [named]);
    const rows = exact ? [exact] : await tx.all("SELECT id FROM controller_work_items WHERE id LIKE ? LIMIT 2", [`${named}%`]);
    const [only] = rows;
    if (only !== undefined && rows.length === 1 && String(only.id) !== id) return String(only.id);
  }
  return null;
}

/**
 * In `tx`, when item `id` closes as rejected (design 02-tasks-build): its open linked tasks follow its replacement. The
 * replacement is the item the reject `reason` names (namedReplacement); else, for a split parent, its phases: every
 * phase closed completes the tasks, as completeLinkedTasks does, and an open phase takes them (the highest-numbered
 * one). A moved task stores `Moved from <id>` in `link_note`, and one moved to an item already closed as completed is
 * completed at once. With no replacement nothing changes: the task stays open for the owner. Each write is
 * conditional on the task being open and still linked to `id`, so a second call changes nothing.
 */
async function followReplacement(db: SqlDriver, tx: SqlExecutor, id: WorkItemId, reason: string | null, now: Timestamp): Promise<void> {
  const open = await tx.all("SELECT id FROM controller_tasks WHERE work_item_id = ? AND done_at IS NULL ORDER BY id", [id]);
  if (open.length === 0) return;
  let to = await namedReplacement(tx, id, reason);
  if (to === null) {
    const phases = await tx.all("SELECT id, stage FROM controller_work_items WHERE parent_id = ? AND phase IS NOT NULL ORDER BY phase DESC", [id]);
    if (phases.length === 0) return;
    const openPhase = phases.find((p) => p.stage !== "CLOSED");
    if (openPhase === undefined) {
      await completeLinkedTasks(db, tx, id, now);
      return;
    }
    to = String(openPhase.id);
  }
  for (const t of open) {
    await tx.run("UPDATE controller_tasks SET work_item_id = ?, link_note = ? WHERE id = ? AND work_item_id = ? AND done_at IS NULL", [to, `Moved from ${id}`, String(t.id), id]);
  }
  const [target] = await tx.all("SELECT stage, close_reason FROM controller_work_items WHERE id = ?", [to]);
  if (target?.stage === "CLOSED" && target.close_reason === "completed") await completeLinkedTasks(db, tx, to as WorkItemId, now);
}

/** In `tx`, on the first move of `item` to CLOSED (design 02-tasks-build): completed completes its tasks, rejected moves them to its replacement. */
export async function onItemClosed(db: SqlDriver, tx: SqlExecutor, item: WorkItem, now: Timestamp): Promise<void> {
  if (item.close_reason === "completed") await completeLinkedTasks(db, tx, item.id, now);
  if (item.close_reason === "rejected") await followReplacement(db, tx, item.id, item.spec_feedback, now);
}

/** completeLinkedTasks in its own transaction. */
export async function closeLinkedTasks(db: SqlDriver, work_item_id: WorkItemId, now: Timestamp): Promise<Task[]> {
  return db.transaction((tx) => completeLinkedTasks(db, tx, work_item_id, now));
}
