// The post an ActivitySource is started with (design 08-activity): each event whose host is on the skip list, or
// outside a non-empty allow list, is dropped before the store sees it; the rest are stored in activity_events through
// the FactoryStore, each (source, at, host, url) once, with its kind and duration_ms when the source sent them.

import type { Timestamp } from "../shared/types.js";
import type { ActivityConfig } from "./config.js";
import type { ActivityEventStore, NewActivityEvent } from "../interfaces/factory-store.js";
import type { ActivityPost, PostedActivityEvent } from "./activity-source.js";

/** Whether `host` or a domain it is under is in `list` (lower-case hosts). */
const listed = (host: string, list: readonly string[]): boolean => list.some((h) => host === h || host.endsWith(`.${h}`));

/** False for a host on the skip list (or under one), or outside a non-empty allow list; the skip list wins. */
export function hostAllowed(host: string, lists: Pick<ActivityConfig, "skip_hosts" | "allow_hosts">): boolean {
  const h = host.toLowerCase();
  if (listed(h, lists.skip_hosts)) return false;
  return lists.allow_hosts.length === 0 || listed(h, lists.allow_hosts);
}

/** The stored form of `e`, or null when it names no host or no time. */
function toEvent(source: string, e: PostedActivityEvent): NewActivityEvent | null {
  const host = typeof e.host === "string" ? e.host.trim().toLowerCase() : "";
  const ms = typeof e.at === "string" ? Date.parse(e.at) : Number.NaN;
  if (host === "" || Number.isNaN(ms)) return null;
  return {
    source, host, url: e.url ?? "", title: e.title ?? "", at: new Date(ms).toISOString() as Timestamp,
    ...(e.kind === undefined ? {} : { kind: e.kind }),
    ...(e.duration_ms === undefined ? {} : { duration_ms: e.duration_ms }),
  };
}

/** The post for the source named `source`, filtering by `lists` and storing through `store`. */
export function activityPost(store: Pick<ActivityEventStore, "addActivityEvents">, source: string, lists: Pick<ActivityConfig, "skip_hosts" | "allow_hosts">): ActivityPost {
  return async (events) => {
    const keep: NewActivityEvent[] = [];
    for (const e of events) {
      const event = toEvent(source, e);
      if (event && hostAllowed(event.host, lists)) keep.push(event);
    }
    return { stored: await store.addActivityEvents(keep), skipped: events.length - keep.length };
  };
}
