// The tasks capabilities (design 02-tasks, 09-api-registry): tasks.list, the Tasks page's views (GET /api/v1/tasks),
// tasks.create, one plain task from quick-add words (POST /api/v1/tasks: the Tasks page's and the desktop shell's
// quick-add box), tasks.preview (GET /api/v1/tasks/preview, the quick-add field's preview), the page's row actions
// tasks.edit, .done, .reopen, .delete and .sub, tasks.body (the description dialog), tasks.build (Build this),
// tasks.create-in-project (POST /api/v1/tasks/create: the id tasks.create is POST /api/v1/tasks's) and tasks.project.
// The handlers stay in src/ui/tasks-api.ts and src/ui/projects-api.ts; tasks.create stores the task with the store's
// addTask, the method `factory task add` and the chat's add_task call too. The registry's write route checks the
// pauses token, the same per-process token the page reads as csrf_token. Each input schema refuses an undeclared field
// or a wrong type with the registry's 400; each handler keeps its own checks (400, 404, 409, 503). The handlers are
// imported inside each run, so scripts/gen-api.mjs never loads them.
import type { ApiResult } from "../../ui/api.js";
import { type Declared, type Refusal, declare } from "../registry.js";
import { array, boolean, integer, jsonObject, nullable, object, optional, string } from "../schema.js";

const handlers = () => import("../../ui/tasks-api.js");
const answer = async <T>(r: Promise<ApiResult>): Promise<T | Refusal> => (await import("../../ui/api.js")).answerOf<T>(await r);

/** The Tasks page's views, as readTasks answers them: each row and event a JSON object, its strings withheld. */
const TASKS_OUTPUT = object({
  as_of: string(), today_date: string(), today: jsonObject(), upcoming: array(jsonObject()), projects: array(jsonObject()),
  active_projects: array(jsonObject()), calendar: array(jsonObject()), csrf_token: nullable(string()), can_build: boolean(), add_key: string(),
});

/** One task as its handler answers it (the title and description withheld). */
const TASK_OUTPUT = object({ task: jsonObject() });
/** A built task: its work item, created false when the task already had it. */
const BUILT_OUTPUT = object({ task_id: string(), work_item_id: string(), created: boolean() });
/** What the quick-add words would store: ok false with only the parser's reason. */
const PREVIEW_OUTPUT = object({
  ok: boolean(), reason: optional(string()), title: optional(string()), due_date: optional(nullable(string())), due_time: optional(nullable(string())),
  recurrence: optional(nullable(string())), projects: optional(array(string())), priority: optional(nullable(integer())), list: optional(nullable(string())),
  duration_minutes: optional(nullable(integer())), unread: optional(array(string())),
});

export const TASKS: readonly Declared[] = [
  declare({
    id: "tasks.list", area: "tasks",
    description: "The plain tasks' views (Today, Upcoming and Projects by #list): the open tasks and the recently done ones, with the stored calendar events; "
      + "?project=<slug> keeps only that task project's tasks (400 for an archived project, 404 for an unknown one).",
    permission: "read", method: "GET", path: "/api/v1/tasks",
    input: object({ project: optional(string()) }), output: TASKS_OUTPUT,
    run: async (c, i) => answer((await handlers()).readTasks(c.d, i.project ?? null)),
  }),
  declare({
    id: "tasks.create", area: "tasks",
    description: "Add one plain task from quick-add words (today, tomorrow or YYYY-MM-DD, HH:MM, !1 to !3, #list, +project, every day/week/month; the rest is its title) "
      + "under the caller's id (tk_ and 8 to 64 characters), so a retry adds one task; project is the page's tab unless the words name one. "
      + "body is the task's text. chat_image_ids (the IDs of stored chat images, at most 5) build the task into a work item at once, as tasks.build does, "
      + "and copy those images onto it as its attachments, under new ids (the chat keeps its own); 409 for an unknown image or no stored project key.",
    permission: "owner", method: "POST", path: "/api/v1/tasks",
    input: object({ id: string(), words: string(), project: optional(string()), body: optional(string()), chat_image_ids: optional(array(string())) }), output: object({ task: jsonObject() }),
    run: async (c, i) => answer((await handlers()).writeTask(c.d, i)),
  }),
  declare({
    id: "tasks.preview", area: "tasks",
    description: "What tasks.create would store for these quick-add words, from the same parser, with the due day resolved at the server's clock, and the words that look like "
      + "quick-add words but were not read; words the parser refuses answer ok false with its reason. Reads no store row and writes nothing.",
    permission: "read", method: "GET", path: "/api/v1/tasks/preview",
    input: object({ words: string() }), output: PREVIEW_OUTPUT,
    run: async (c, i) => answer((await handlers()).readTaskPreview(c.d, i.words)),
  }),
  declare({
    id: "tasks.edit", area: "tasks", without_asking: true,
    description: "Edit a task with quick-add words, as `factory task edit`: the title and each of date, time, duration, priority and list the words name; +slug adds it to that project. "
      + "unread lists the day words kept in the title. 400 for words the parser refuses (an unread day word that would set a date or time, or be the whole title), a recurrence or an unknown or archived project; 404 for an unknown task; 409 for a done one.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/edit",
    input: object({ id: string(), words: string() }), output: object({ task: jsonObject(), unread: array(string()) }),
    run: async (c, i) => answer((await handlers()).writeTaskEdit(c.d, i)),
  }),
  declare({
    id: "tasks.done", area: "tasks", without_asking: true,
    description: "Complete a task, as `factory task done`: completed is false when it was already done, next_id the next occurrence of a recurring one. 404 for an unknown task.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/done",
    input: object({ id: string() }), output: object({ task_id: string(), completed: boolean(), next_id: nullable(string()) }),
    run: async (c, i) => answer((await handlers()).writeTaskDone(c.d, i)),
  }),
  declare({
    id: "tasks.reopen", area: "tasks",
    description: "Reopen a done task, as `factory task reopen` (the Tasks page's undo): reopened is false when it was not done, removed_next the open next occurrence it deleted. "
      + "404 for an unknown task; 409 when a recurring task's next occurrence is done.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/reopen",
    input: object({ id: string() }), output: object({ task_id: string(), reopened: boolean(), removed_next: nullable(string()) }),
    run: async (c, i) => answer((await handlers()).writeTaskReopen(c.d, i)),
  }),
  declare({
    id: "tasks.delete", area: "tasks",
    description: "Delete a task, as `factory task delete`; with_sub_tasks true deletes every sub-task with it in one transaction. "
      + "404 for an unknown task; 409 naming its open sub-tasks while it has any and with_sub_tasks is not true.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/delete",
    input: object({ id: string(), with_sub_tasks: optional(boolean()) }), output: object({ task_id: string(), deleted_sub_tasks: array(string()) }),
    run: async (c, i) => answer((await handlers()).writeTaskDelete(c.d, i)),
  }),
  declare({
    id: "tasks.sub", area: "tasks", without_asking: true,
    description: "Add a sub-task from quick-add words under a parent task, as `factory task sub`, under the caller's id, so a retry adds one. "
      + "unread lists the day words kept in the title. 400 for words the parser refuses or an unknown or archived project; 404 for an unknown parent; 409 when the parent is itself a sub-task.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/sub",
    input: object({ parent: string(), id: string(), words: string() }), output: object({ task: jsonObject(), unread: array(string()) }),
    run: async (c, i) => answer((await handlers()).writeTaskSub(c.d, i)),
  }),
  declare({
    id: "tasks.body", area: "tasks", without_asking: true,
    description: "Set a task's description, trimmed; an empty one clears it. A built task's work item keeps the text it was built with. "
      + "400 for a description over the limit; 404 for an unknown task; 409 for a done one.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/body",
    input: object({ id: string(), body: string() }), output: TASK_OUTPUT,
    run: async (c, i) => answer((await handlers()).writeTaskBody(c.d, i)),
  }),
  declare({
    id: "tasks.build", area: "tasks",
    description: "Build a task (Build this, as `factory task build`): a work item from its title and description; created is false when the task already had one. "
      + "503 with no actor; 409 for a done or unknown task or no stored project key.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/build",
    input: object({ id: string() }), output: BUILT_OUTPUT,
    run: async (c, i) => answer((await handlers()).writeTaskBuild(c.d, i)),
  }),
  declare({
    id: "tasks.chat-build", area: "tasks",
    description: "Build a change the chat asked for (the chat's build_change, on the owner's Build): one local work item from title and body, its source ID `id`, which starts `local-chat-`, "
      + "so a retry answers the same item and created is false. 503 with no actor; 400 for an ID that does not start so; 409 for no stored project key.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/chat-build",
    input: object({ id: string(), title: string(), body: string() }), output: object({ work_item_id: string(), created: boolean() }),
    run: async (c, i) => answer((await handlers()).writeChatBuild(c.d, i)),
  }),
  declare({
    id: "tasks.create-in-project", area: "tasks",
    description: "Add a task to a task project and build it at once, as `factory task create --project`: a local work item whose problem holds body, under the caller's id, "
      + "so a retry answers the same item. 409 for an unknown or archived project or no stored project key.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/create",
    input: object({ id: string(), title: string(), body: string(), project: string() }), output: BUILT_OUTPUT,
    run: async (c, i) => answer((await handlers()).writeTaskCreate(c.d, i)),
  }),
  declare({
    id: "tasks.project", area: "tasks", without_asking: true,
    description: "Add a task to a task project (add true) or remove it (add false); changed is false when it was in that state already. "
      + "404 for an unknown task or project; 400 when add names an archived project.",
    permission: "owner", method: "POST", path: "/api/v1/tasks/project",
    input: object({ id: string(), project: string(), add: boolean() }), output: object({ task_id: string(), project: string(), changed: boolean() }),
    run: async (c, i) => answer((await import("../../ui/projects-api.js")).writeTaskProject(c.d, i)),
  }),
];
