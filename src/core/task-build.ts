import type { FactoryStore } from "../interfaces/factory-store.js";

export { localItemOf } from "./coordination.js"; export { LOCAL_ID, dependsOnId } from "../shared/stores/coordination.js";
import { ProjectRefused, projectRefusal, taskBody } from "./tasks.js";
import { type Task } from "../shared/stores/tasks.js";
import type { UserId, WorkItem } from "../shared/types.js";

/**
 * Records `item`'s edge to `dep` (the local item a `--depends-on` id names, by its source id) as soon as the item is
 * created (design 05-dependencies, 2026-11-27): the claim holds a queued implement run on an unmerged edge, and the
 * coordination pass, which otherwise writes the edge from the `Depends on:` line, may come only after a free worker
 * has claimed the run that the spec's approval queued. The links stay unread, so that pass still reads them.
 */
export async function recordDependsOn(
  store: Pick<FactoryStore, "replaceDependencyEdges">, item: Pick<WorkItem, "id">, dep: Pick<WorkItem, "source">,
): Promise<void> {
  await store.replaceDependencyEdges(item.id, [{ depends_on: dep.source.id, kind: "depends_on" }]);
}

/** `task create --help`: its flags, `--depends-on` among them. */
export const CREATE_HELP = "--title <t> --body-file <f> [--project <project_slug>] [--depends-on <id>]. `--depends-on <id>` writes a " +
  "`Depends on: <id>` line in the item's problem, so its implement run (and every phase's, if it is split) waits until that local item (wi_… or its short ID, `wi_` optional, or a built task tk_…) merges";

/**
 * Build this (design 02-tasks, issue #607): a plain task sent to intake as one local work item, the link stored on
 * the task. The item's source ID is `local-task-<task id>`, so createWorkItem (idempotent on the source) returns the
 * same item on a retry, and the link is set only while unset, so a second build changes nothing.
 *
 * Create under a project (createProjectTask): `factory task create --project <slug>` and POST /api/v1/tasks/create
 * store a plain task in that project, the request's body as its description, and build it, as above.
 */

/** Why a local item cannot be made yet: the configured repo's project key is not stored. */
export const NO_PROJECT_KEY = "no project is stored yet: start the factory once (`npm run factory -- dev`) so it records the configured repo";

/** The source ID prefix of a work item the chat built (build_change): `local-chat-<turn id>`. */
export const CHAT_BUILD_SOURCE = "local-chat-";

/** A local work item with its triage run queued: `task create` and `task build` both make one. */
export function createLocalItem(
  store: Pick<FactoryStore, "createWorkItem">,
  i: { source_id: string; title: string; body: string; project: string; user: UserId },
): Promise<{ item: WorkItem; created: boolean }> {
  const source = { type: "local" as const, id: i.source_id, link: `local:${i.source_id}` };
  return store.createWorkItem(
    { source, title: i.title, requester_id: i.user, project: i.project, problem: `${i.title}\n\n${i.body}`.trim(), resources: [source.link] },
    { kind: "user", id: i.user },
    { enqueue: { kind: "triage", idempotency_key: `${source.type}:${source.id}:triage` } },
  );
}

type BuildTaskResult =
  | { ok: false; reason: string }
  /** `created`: false when the task already had its item (nothing written). */
  | { ok: true; task: Task; item: WorkItem; created: boolean };

const taskSourceId = (taskId: string) => `local-task-${taskId}`;

/**
 * Builds task `id` as `user` in `project`, its stored description below the title in the item's problem (a later edit
 * of the description changes the task, not the item). Refused, with nothing written: an unknown task, a done task, and no stored
 * project key (null). A task already linked answers its item and writes nothing.
 */
export async function buildTask(
  store: Pick<FactoryStore, "getTask" | "linkTask" | "createWorkItem" | "getWorkItem">,
  id: string,
  project: string | null,
  user: UserId,
): Promise<BuildTaskResult> {
  const task = await store.getTask(id);
  if (task === null) return { ok: false, reason: `no task ${id}` };
  if (task.done_at !== null) return { ok: false, reason: `${id} is done: only an open task can be built` };
  if (task.work_item_id !== null) {
    const item = await store.getWorkItem(task.work_item_id);
    if (item) return { ok: true, task, item, created: false };
  }
  if (project === null) {
    return { ok: false, reason: NO_PROJECT_KEY };
  }
  const { item, created } = await createLocalItem(store, { source_id: taskSourceId(task.id), title: task.title, body: task.body ?? "", project, user });
  const linked = await store.linkTask(task.id, item.id);
  return { ok: true, task: linked ?? task, item, created };
}

/**
 * A new task `task_id` titled `title` in task project `slug`, `body` its description (taskBody), built at once as a
 * local work item whose problem holds it (buildTask). Refused, with nothing written: no stored project key (null), a
 * description over MAX_TASK_BODY, and an unknown or archived project.
 * A retry with the same task ID adds nothing and answers the same item.
 */
export async function createProjectTask(
  store: Pick<FactoryStore, "getProjectBySlug" | "addTask" | "getTask" | "linkTask" | "createWorkItem" | "getWorkItem">,
  i: { task_id: string; title: string; body: string; slug: string; project: string | null; user: UserId },
): Promise<BuildTaskResult> {
  if (i.project === null) return { ok: false, reason: NO_PROJECT_KEY };
  const p = await store.getProjectBySlug(i.slug);
  if (p === null) return { ok: false, reason: projectRefusal(i.slug, "not_found") };
  if (p.archived_at !== null) return { ok: false, reason: projectRefusal(p.slug, "archived") };
  const body = taskBody(i.body);
  if (!body.ok) return body;
  try {
    await store.addTask({ id: i.task_id, title: i.title, body: body.body, list: null, priority: null, due: null, due_time: null, recurrence: null, created_by: i.user, projects: [p.slug] });
  } catch (err) {
    // Archived or deleted since the read above: the store rolled the task back.
    if (err instanceof ProjectRefused) return { ok: false, reason: err.message };
    throw err;
  }
  return buildTask(store, i.task_id, i.project, i.user);
}

/**
 * Task `id`, built as a local work item (buildTask), with the stored chat images `image_ids` copied onto it as its
 * attachments (design 04-chat-agent, 02-attachments): the picture a chat message carried goes to the item's triage.
 * Refused: what buildTask refuses, an image ID that is not stored, and an item that left New (nothing is copied).
 * A retry adds no second copy.
 */
export async function buildTaskWithImages(
  store: Pick<FactoryStore, "getTask" | "linkTask" | "createWorkItem" | "getWorkItem" | "copyChatImages">,
  id: string, project: string | null, user: UserId, image_ids: readonly string[],
): Promise<BuildTaskResult> {
  const built = await buildTask(store, id, project, user);
  if (!built.ok) return built;
  const copied = await store.copyChatImages(built.item.id, [...new Set(image_ids)], user);
  return copied === null ? { ok: false, reason: `the images were not attached: one is not stored, or ${built.item.id} left triage` } : built;
}
