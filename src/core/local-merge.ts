// The local merge (design 05-sources, Local items): `factory merge <id>` merges an item's local branch into the
// factory repo's local base branch, through the sandbox the controller already holds (as the merge check does),
// so core runs no git. Never automatic. With a forge that pushes a base, the merge queues one base push, which
// outbound's `local` target brings to the remote later (`BaseSyncSandbox` here, `Forge.pushBase` there).

import type { SourceRef, WorkItem } from "../shared/types.js";
import type { NewThreadDelivery, ThreadLinkField } from "../interfaces/factory-store.js";
import type { Forge } from "../shared/forge.js";
import { LOCAL_SOURCE } from "../shared/local-commands.js";

// The red-main check's runner (design 03-risk), read by the unit through this module.
export { runChecks } from "./checks.js";

/**
 * Where a factory message on `it`'s thread is delivered (issue #282): nowhere for a local item, whose thread is its
 * surface; else the item's own source, on `target` (e.g. the item's PR) when it is of that source's type.
 */
export function threadDelivery(it: Pick<WorkItem, "source">, target: SourceRef, link: ThreadLinkField | null = null): NewThreadDelivery | null {
  const type = it.source.type;
  return type === LOCAL_SOURCE ? null : { source_type: type, target: target.type === type ? target : it.source, link_field: link };
}

/**
 * The controller's forge and link reader (issue #273; design 05-sources, Local items): a selected forge is both.
 * With none, `local` (the local forge compose builds) reads links, and is the forge too only when it pushes the base
 * (`merge_queue.push_base` and an origin), so the default stays no forge, no push row and no remote call.
 */
export function forgeRoles(selected: Forge | null, local: Forge): { forge: Forge | null; links: Forge } {
  if (selected) return { forge: selected, links: selected };
  return { forge: local.pushBase ? local : null, links: local };
}
