import type { WorkItem } from "../shared/types.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import type { Task } from "../shared/stores/tasks.js";
import { shortTaskId } from "./tasks.js";
import type { CliResult, LocalCliDeps } from "./local-cli-run.js";

/** A work item's short ID, as the dashboard shows it: the 8 hex characters after `wi_`; any other ID as it is. */
export const shortItemId = (id: string): string => /^wi_([0-9a-f]{8})/.exec(id)?.[1] ?? id;

/**
 * The item a token names, for `task show`, every item command and `help` (design 05-sources, short IDs): the token, `wi_`
 * optional, is a prefix of its ID; one with no hex after `wi_` reads nothing. None or several (listed) is a refusal.
 */
export async function resolveItem(store: Pick<FactoryStore, "findWorkItemIds" | "getWorkItem">, token: string): Promise<WorkItem | CliResult> {
  const rest = token.replace(/^wi_/, "");
  const ids = /[0-9a-f]/.test(rest) ? await store.findWorkItemIds(`wi_${rest}`) : [];
  const item = ids.length === 1 ? await store.getWorkItem(ids[0]!) : null;
  return item ?? { code: 1, lines: ids.length > 1 ? [`${token} names ${ids.length} work items; give more of its ID:`, ...ids.map((id) => `  ${id}\t${shortItemId(id)}`)] : [`no work item ${token}`] };
}

/**
 * The task a token names, for every task command (design 02-tasks, short task IDs): its exact ID, else a prefix of 8 or
 * more lowercase hex characters or dashes, `tk_` optional, of exactly one task's ID. None or several (listed) is a refusal.
 */
export async function resolveTask(store: Pick<FactoryStore, "getTask" | "findTaskIds">, token: string): Promise<Task | CliResult> {
  const exact = await store.getTask(token);
  if (exact) return exact;
  const rest = token.replace(/^tk_/, "");
  const ids = /^[0-9a-f-]{8,}$/.test(rest) ? await store.findTaskIds(`tk_${rest}`) : [];
  const tasks = (await Promise.all(ids.map((id) => store.getTask(id)))).filter((t): t is Task => t !== null);
  if (tasks.length === 1) return tasks[0]!;
  return { code: 1, lines: tasks.length > 1 ? [`${token} names ${tasks.length} tasks; give more of its ID:`, ...tasks.map((t) => `  ${shortTaskId(t.id)}\t${t.title}\t${t.id}`)] : [`No task ${token}`] };
}

/** A new task's ID in the dashboard's format (web/src/views/tasks/shared.ts `newId`): `tk_` and the new ID's characters without dashes, 32 hex for a UUID. */
export const newTaskId = (d: Pick<LocalCliDeps, "newId">) => `tk_${d.newId().replace(/-/g, "")}`;
