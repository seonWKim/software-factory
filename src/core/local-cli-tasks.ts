import type { Project } from "../shared/stores/projects.js";
import { needsDueDate } from "./quick-add.js";
import { projectSlug } from "./projects.js";
import { ProjectRefused, projectRefusal, taskLine } from "./tasks.js";
import { buildTask } from "./task-build.js";
import { newTaskId, resolveTask, shortItemId } from "./local-cli-refs.js";
import type { CliAction, CliResult, LocalCliDeps } from "./local-cli-run.js";

/** The most items, and the most open tasks, `task list` reads. */ export const TASK_LIST_LIMIT = 200;

/** The actions `runTaskCommand` runs: the task commands, the task-project links and `project`. */
export type TaskAction = Extract<CliAction, { action: "build" | "add" | "done" | "reopen" | "edit" | "delete" | "sub" | "list" | "task_project" | "task_move" | "project" }>;

/** One project as `project` prints it: `+slug`, its name, and `archived` for an archived one. */
const projectLine = (p: Project) => [`+${p.slug}`, p.name, ...(p.archived_at === null ? [] : ["archived"])].join("\t");

/** The store write's ProjectRefused as a failed result (its reason), anything else thrown again. */
async function orRefused(fail: (line: string) => CliResult, run: () => Promise<CliResult>): Promise<CliResult> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ProjectRefused) return fail(err.message);
    throw err;
  }
}

/** The task commands, `task project`/`task move` and `project`, as `runLocalCli` dispatches them. */
export async function runTaskCommand(d: LocalCliDeps, a: TaskAction, fail: (line: string) => CliResult, claim: () => Promise<unknown>): Promise<CliResult> {
  const user = d.identity.user;
  switch (a.action) {
    case "build": {
      const t = await resolveTask(d.store, a.id);
      if ("lines" in t) return t;
      const r = await buildTask(d.store, t.id, await d.project(), user);
      if (!r.ok) return fail(r.reason);
      if (r.created) await claim();
      return { code: 0, lines: [r.created ? `built ${t.id} as ${r.item.id}` : `${t.id} was already built as ${r.item.id}`] };
    }
    case "add":
      return orRefused(fail, async () => {
        const task = await d.store.addTask({ ...a.task, id: newTaskId(d), created_by: user });
        await claim();
        return { code: 0, lines: [taskLine(task), ...(a.unread?.length ? [`Not understood, kept in the title: ${a.unread.join(", ")}`] : [])] };
      });
    case "done": {
      const t = await resolveTask(d.store, a.id);
      if ("lines" in t) return t;
      const r = await d.store.completeTask(t.id);
      if (!r.ok) return fail(`no task ${t.id}`);
      const done = r.completed ? `done ${t.id}` : `${t.id} was already done`;
      return { code: 0, lines: [done, ...(r.next ? [`next: ${taskLine(r.next)}`] : [])] };
    }
    case "reopen": {
      const t = await resolveTask(d.store, a.id);
      if ("lines" in t) return t;
      const r = await d.store.reopenTask(t.id);
      if (!r.ok) return fail(r.reason === "next_done" ? `${t.id}'s next occurrence ${r.next.id} is done: reopen that one first` : `no task ${t.id}`);
      if (!r.reopened) return { code: 0, lines: [`${t.id} was not done`] };
      return { code: 0, lines: [`reopened ${t.id}`, ...(r.removed_next ? [`removed its next occurrence ${r.removed_next}`] : [])] };
    }
    case "edit":
      return orRefused(fail, async () => {
        const t = await resolveTask(d.store, a.id);
        if ("lines" in t) return t;
        const r = await d.store.updateTask(t.id, a.edit);
        if (r.ok) return { code: 0, lines: [`edited ${taskLine(r.task)}`, ...(a.unread?.length ? [`Not understood, kept in the title: ${a.unread.join(", ")}`] : [])] };
        if (r.reason === "needs_due_date") return fail(needsDueDate(r.recurrence));
        return fail(r.reason === "done" ? `${t.id} is done: a done task cannot be edited` : `no task ${t.id}`);
      });
    case "delete": {
      const t = await resolveTask(d.store, a.id);
      if ("lines" in t) return t;
      const r = await d.store.deleteTask(t.id);
      if (r.ok) return { code: 0, lines: [`deleted ${t.id}`, ...(r.detached.length > 0 ? [`detached done sub-tasks: ${r.detached.map((t) => t.id).join(", ")}`] : [])] };
      if (r.reason === "open_sub_tasks") return fail(`${t.id} has open sub-tasks: ${r.sub_tasks.map((s) => s.id).join(", ")}; complete or delete them first`);
      return fail(`no task ${t.id}`);
    }
    case "sub":
      return orRefused(fail, async () => {
        const parent = await resolveTask(d.store, a.parent);
        if ("lines" in parent) return parent;
        const r = await d.store.addSubTask(parent.id, { ...a.task, id: newTaskId(d), created_by: user });
        if (r.ok) {
          await claim();
          return { code: 0, lines: [taskLine(r.task), ...(a.unread?.length ? [`Not understood, kept in the title: ${a.unread.join(", ")}`] : [])] };
        }
        return fail(r.reason === "nested" ? `${parent.id} is a sub-task: a sub-task cannot have sub-tasks` : `no task ${parent.id}`);
      });
    case "list": {
      if (a.project !== undefined) {
        // A task project's slug, never the repository `owner/name` the settings commands' --project takes.
        const project = await d.store.getProjectBySlug(projectSlug(a.project) ?? "");
        if (project === null) return fail(projectRefusal(a.project, "not_found"));
        if (project.archived_at !== null) return fail(projectRefusal(project.slug, "archived"));
        const open = await d.store.listTasks(TASK_LIST_LIMIT);
        const links = await d.store.listTaskProjectSlugs(open.map((t) => t.id));
        const tasks = open.filter((t) => links[t.id]?.includes(project.slug));
        return { code: 0, lines: tasks.length === 0 ? [`no open tasks in +${project.slug}`] : tasks.map((t) => taskLine(t, links[t.id] ?? [])) };
      }
      const items = (await d.store.listWorkItems(TASK_LIST_LIMIT)).filter((i) => i.source.type === "local");
      const tasks = await d.store.listTasks(TASK_LIST_LIMIT);
      const links = await d.store.listTaskProjectSlugs(tasks.map((t) => t.id));
      const lines = items.length === 0 ? ["no local work items"] : items.map((i) => [i.id, shortItemId(i.id), i.title ?? "", i.stage, i.blocked_reason ?? "-"].join("\t"));
      // Plain tasks in their own section after the work items (design 02-tasks), only when there are any.
      return { code: 0, lines: tasks.length === 0 ? lines : [...lines, "", "Tasks", ...tasks.map((t) => taskLine(t, links[t.id] ?? []))] };
    }
    case "task_project": {
      const project = await d.store.getProjectBySlug(a.slug);
      if (project === null) return fail(projectRefusal(a.slug, "not_found"));
      const t = await resolveTask(d.store, a.id);
      if ("lines" in t) return t;
      if (!a.add) {
        const removed = await d.store.removeTaskFromProject(project.id, t.id);
        return { code: 0, lines: [removed ? `took ${t.id} out of +${a.slug}` : `${t.id} was not in +${a.slug}`] };
      }
      const r = await d.store.addTaskToProject(project.id, t.id);
      if (!r.ok) return fail(r.reason === "task_not_found" ? `no task ${t.id}` : projectRefusal(a.slug, r.reason === "archived" ? "archived" : "not_found"));
      if (r.changed) await claim();
      return { code: 0, lines: [r.changed ? `added ${t.id} to +${a.slug}` : `${t.id} was already in +${a.slug}`] };
    }
    case "task_move": {
      const from = await d.store.getProjectBySlug(a.from);
      if (from === null) return fail(projectRefusal(a.from, "not_found"));
      const to = await d.store.getProjectBySlug(a.to);
      if (to === null) return fail(projectRefusal(a.to, "not_found"));
      const t = await resolveTask(d.store, a.id);
      if ("lines" in t) return t;
      const r = await d.store.moveTaskToProject(t.id, from.id, to.id);
      if (!r.ok) {
        if (r.reason === "task_not_found") return fail(`no task ${t.id}`);
        return fail(r.reason === "not_linked" ? `${t.id} was not in +${a.from}` : projectRefusal(a.to, r.reason === "archived" ? "archived" : "not_found"));
      }
      if (r.changed) await claim();
      return { code: 0, lines: [r.changed ? `moved ${t.id} from +${a.from} to +${a.to}` : `${t.id} was already moved from +${a.from} to +${a.to}`] };
    }
    case "project":
      return runProject(d, a, fail, claim);
  }
}

/** `factory project <verb>`: the task projects' store methods, a slug looked up active or archived. */
async function runProject(
  d: LocalCliDeps, a: Extract<CliAction, { action: "project" }>, fail: (line: string) => CliResult, claim: () => Promise<unknown>,
): Promise<CliResult> {
  const ok = (...lines: string[]): CliResult => ({ code: 0, lines });
  if (a.verb === "list") {
    const projects = await d.store.listProjects(a.archived ? "archived" : "active");
    return ok(...(projects.length === 0 ? [a.archived ? "no archived projects" : "no projects"] : projects.map(projectLine)));
  }
  if (a.verb === "create") {
    const r = await d.store.createProject({ id: `pj_${d.newId()}`, name: a.name, created_by: d.identity.user });
    if (!r.ok) return fail(r.reason === "invalid_name" ? r.error : `project "${r.project.slug}" exists already${r.project.archived_at === null ? "" : " (archived)"}`);
    await claim();
    return ok(projectLine(r.project));
  }
  const project = await d.store.getProjectBySlug(a.slug);
  if (project === null) return fail(projectRefusal(a.slug, "not_found"));
  await claim();
  switch (a.verb) {
    case "rename": {
      const r = await d.store.renameProject(project.id, a.name);
      if (r.ok) return ok(`renamed +${a.slug} to ${projectLine(r.project)}`);
      return fail(r.reason === "invalid_name" ? r.error : r.reason === "slug_taken" ? `project "${r.project.slug}" exists already` : projectRefusal(a.slug, "not_found"));
    }
    case "archive":
    case "restore": {
      const r = a.verb === "archive" ? await d.store.archiveProject(project.id) : await d.store.restoreProject(project.id);
      if (!r.ok) return fail(projectRefusal(a.slug, "not_found"));
      const done = a.verb === "archive" ? "archived" : "restored";
      return ok(r.changed ? `${done} +${a.slug}` : `+${a.slug} was already ${a.verb === "archive" ? "archived" : "active"}`);
    }
    case "delete": {
      const r = await d.store.deleteProject(project.id);
      if (!r.ok) return fail(projectRefusal(a.slug, "not_found"));
      return ok(`deleted +${a.slug}`, ...(r.unlinked.length > 0 ? [`took out its tasks: ${r.unlinked.join(", ")}`] : []));
    }
  }
}
