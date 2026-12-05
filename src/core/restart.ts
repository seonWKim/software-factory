// The `restart` item command (design 04-gate-commands, restart): the item page's Restart app button and
// `factory restart <id>` store the same app request; the controller refuses it or queues one restart run, the worker
// runs `repo.restart_command` in the repo's base checkout, and the controller posts the result in the item's thread.
// No item field changes. Without the command, the local merge reply says how to run the result (runHint).
 
import { refusalText } from "../shared/commands.js";

import type { UserId, WorkItemId } from "../shared/types.js";
import type { FactoryStore } from "../interfaces/factory-store.js"; import { restartRefusal } from "../shared/restart.js";

/** The app request's command, the run kind and the CLI word. */
export const RESTART_COMMAND = "restart";

/** What `factory restart <id>` needs: the store, the CLI identity, the configured command and a new request key. */
export interface RestartRequestDeps {
  store: Pick<FactoryStore, "getWorkItem" | "recordAppCommandRequest">;
  user: UserId;
  command: readonly string[] | undefined;
  newKey: () => string;
}

/**
 * `factory restart <id>`: the same app request the item page's Restart app button stores (command `restart`, the
 * item ID), as the CLI identity, after the controller's refusal check so a refusal writes nothing. The controller
 * checks the owner and the item again when it applies it.
 */
export async function requestRestart(d: RestartRequestDeps, id: string): Promise<{ code: number; lines: string[] }> {
  const item = await d.store.getWorkItem(id as WorkItemId);
  if (!item) return { code: 1, lines: [`no work item ${id}`] };
  const refused = restartRefusal(item, d.command);
  if (refused !== null) return { code: 1, lines: [refusalText("factory restart", refused)] };
  const { request } = await d.store.recordAppCommandRequest({ key: d.newKey(), actor: d.user, command: RESTART_COMMAND, args: { work_item_id: item.id } });
  return {
    code: 0,
    lines: [`stored \`factory restart\` for ${item.id} as ${d.user} (request ${request.seq}); the controller queues the restart and posts its result in the item's thread`],
  };
}
