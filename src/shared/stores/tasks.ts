// Store contract types split out of src/core/tasks.ts so the FactoryStore contract imports only shared/ (RFC 0015 burn-down).

import type { Project, ProjectStore } from "./projects.js";
import type { Timestamp, UserId, WorkItemId } from "../types.js";
import type { NewNotice } from "./notifications.js";

export type Recurrence = "day" | "week" | "month";

export type TaskPriority = 1 | 2 | 3;

/** A due day as typed: a calendar date, or today/tomorrow, which the store resolves with its injected Clock. */
export type DueDay = { date: string } | { days_from_today: 0 | 1 };

/** What quick-add words say about a task (src/core/quick-add.ts). */
export interface TaskFields {
  title: string;
  /** A free `#label`, without the `#`; never a repository key. */
  list: string | null;
  /** 1 is the highest. */
  priority: TaskPriority | null;
  due: DueDay | null;
  /** `HH:MM`, 24-hour. */
  due_time: string | null;
  /** How long the task takes, in minutes; null or left out: none stored. */
  duration_minutes?: number | null;
  recurrence: Recurrence | null;
  /**
   * The slugs of the projects (`+slug`) the store links the task to in the same transaction as the add or edit; an
   * unknown or archived one throws ProjectRefused, so nothing is written. Left out or empty: no link changes.
   */
  projects?: string[];
}

export interface NewTask extends TaskFields {
  /** Chosen by the caller, so a repeated add (a retry, a redelivered chat message) stores nothing more. */
  id: string;
  /** The CLI user's ID from the environment, never a display name. */
  created_by: UserId;
  /** The task's description as taskBody stores it (trimmed; null: none); left out: none. */
  body?: string | null;
}

export interface Task extends Omit<TaskFields, "due" | "duration_minutes" | "projects"> {
  id: string;
  /** How long the task takes, in minutes; null: none stored. */
  duration_minutes: number | null;
  /** `YYYY-MM-DD`, or null. */
  due_date: string | null;
  created_by: UserId;
  created_at: Timestamp;
  done_at: Timestamp | null;
  /** The task a recurring occurrence came from; null for a task someone added. */
  parent_id: string | null;
  /** The work item `task build` made from it (design 02-tasks, issue #607); null until then. Set once. */
  work_item_id: WorkItemId | null;
  /** The task this is a sub-task of (one level: never itself a sub-task); null for a top-level task. */
  parent_task_id: string | null;
  /** When the reminder at the task's time was sent (the sent-marker); null until then, and again once the time changes. */
  reminded_at: Timestamp | null;
  /** The description (design 02-tasks): below the title in the problem of the work item Build this makes; null: none. */
  body: string | null;
}

/** The fields an edit names (`parseQuickEdit`); every field left out keeps its stored value. `projects` adds links, never removes one. */
export type TaskEdit = Partial<TaskFields>;

export type UpdateTaskResult =
  | { ok: true; task: Task }
  | { ok: false; reason: "not_found" | "done" }
  /** The edit leaves a recurring task with no due date, which quick-add refuses too. */
  | { ok: false; reason: "needs_due_date"; recurrence: Recurrence };

export type SetTaskBodyResult = { ok: true; task: Task } | { ok: false; reason: "not_found" | "done" };

export type DeleteTaskResult =
  /**
   * `detached`: its done sub-tasks, now plain tasks (parent_task_id null), on a plain delete. `deleted`: the sub-tasks,
   * open and done, deleted with it (with_sub_tasks); empty on a plain delete.
   */
  | { ok: true; task: Task; detached: Task[]; deleted: Task[] }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "open_sub_tasks"; sub_tasks: Task[] };

export type AddSubTaskResult = { ok: true; task: Task } | { ok: false; reason: "not_found" | "nested" };

export type CompleteTaskResult =
  | { ok: false; reason: "not_found" }
  /** `completed`: false when it was already done (nothing written). `next`: the stored next occurrence of a recurring task. */
  | { ok: true; task: Task; completed: boolean; next: Task | null };

export type ReopenTaskResult =
  | { ok: false; reason: "not_found" }
  /** The recurring task's next occurrence is done too: reopening it would leave two open occurrences. Nothing written. */
  | { ok: false; reason: "next_done"; next: Task }
  /** `reopened`: false when it was open already (nothing written). `removed_next`: the open next occurrence it deleted. */
  | { ok: true; task: Task; reopened: boolean; removed_next: string | null };

/** The store's task methods, part of FactoryStore, with the task projects' (src/core/projects.ts); implemented once in the shared SQL store. */
export interface TaskStore extends ProjectStore {
  /**
   * Inserts the task unless its ID is stored, linked to each project of `t.projects` in the same transaction; returns
   * the stored row either way. Throws ProjectRefused (nothing written) for an unknown or archived project.
   */
  addTask(t: NewTask): Promise<Task>;
  /** The project with that slug, active or archived; null when none has it. Read-only. */
  getProjectBySlug(slug: string): Promise<Project | null>;
  /** The slugs of each task's active projects, sorted; a task in none is left out. Read-only. */
  listTaskProjectSlugs(task_ids: readonly string[]): Promise<Record<string, string[]>>;
  /**
   * The slugs of each work item's source task's active projects (the task whose work_item_id it is), sorted, in one
   * read; an item with no source task or no active project is left out. Read-only.
   */
  listWorkItemProjectSlugs(work_item_ids: readonly string[]): Promise<Record<string, string[]>>;
  /** Open tasks (no done_at), oldest first, at most `limit`. Read-only. */
  listTasks(limit: number): Promise<Task[]>;
  /** The done tasks of `window` (doneWindow), most recently done first; GET /api/v1/tasks reads them beside the open ones (design 02-tasks, done tasks stay). Read-only. */
  listDoneTasks(window: DoneWindow): Promise<DoneTasks>;
  /**
   * Sets done_at, conditional on it being unset, and for a recurring task inserts its next occurrence (parent_id
   * this task, unique) in the same transaction, so a second completion writes nothing.
   */
  completeTask(id: string): Promise<CompleteTaskResult>;
  /**
   * Undoes completeTask (design 02-tasks, undo a completion): sets done_at to NULL, conditional on it being set, and for
   * a recurring task deletes its open next occurrence in the same transaction; refused (next_done) when that one is done.
   */
  reopenTask(id: string): Promise<ReopenTaskResult>;
  getTask(id: string): Promise<Task | null>;
  /** The IDs of the tasks whose ID starts with `prefix`, in ID order (a primary-key range read); none for an empty prefix. */
  findTaskIds(prefix: string): Promise<string[]>;
  /** Sets work_item_id, conditional on it being unset; returns the stored row (null: no such task). */
  linkTask(id: string, work_item_id: WorkItemId): Promise<Task | null>;
  /** Completes every open task linked to `work_item_id`, as completeTask does each; the tasks it completed. */
  closeLinkedTasks(work_item_id: WorkItemId): Promise<Task[]>;
  /**
   * Sets the fields `edit` names on an open task, conditional on done_at unset, and links it to each project of
   * `edit.projects` in the same transaction; a refusal writes nothing, and an unknown or archived project throws ProjectRefused.
   */
  updateTask(id: string, edit: TaskEdit): Promise<UpdateTaskResult>;
  /** Sets the description (taskBody's value) of an open task, conditional on done_at unset; a refusal writes nothing. */
  setTaskBody(id: string, body: string | null): Promise<SetTaskBodyResult>;
  /**
   * Deletes the row. Refused while it has open sub-tasks; its done sub-tasks are detached (parent_task_id null) in the
   * same transaction. With `with_sub_tasks`, every sub-task, open and done, is deleted with it in the same transaction
   * instead (design 02-tasks). A work item linked to any of them is not touched.
   */
  deleteTask(id: string, opts?: { with_sub_tasks?: boolean }): Promise<DeleteTaskResult>;
  /** How many open sub-tasks each task has, over every stored task; a task with none is left out. Read-only. */
  countOpenSubTasks(): Promise<Record<string, number>>;
  /** Inserts `t` as a sub-task of `parent_task_id` unless its ID is stored, linked as addTask links; refused under a sub-task (one level). */
  addSubTask(parent_task_id: string, t: NewTask): Promise<AddSubTaskResult>;
  /** The tasks whose reminder `now` sends (reminderDue), by time. Read-only. */
  listDueReminders(now: Date): Promise<Task[]>;
  /**
   * Sets reminded_at to the notice's time, conditional on the task being open, unreminded and still at `at` (its due
   * date and time), and in the same transaction stores the notice; false (nothing written) when the condition fails.
   */
  remindTask(id: string, at: TaskTime, notice: NewNotice): Promise<boolean>;
}

/** The done tasks one read takes: `from` <= done_at < `before` (no upper bound when `before` is null). */
export interface DoneWindow {
  from: Timestamp;
  before: Timestamp | null;
}

/** One done read: its tasks, most recently done first, and `older`, whether a task was done before the window. */
export interface DoneTasks {
  tasks: Task[];
  older: boolean;
}

/** A task's time: its due date and due time. */
export interface TaskTime {
  due_date: string;
  due_time: string;
}
