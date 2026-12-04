// ActivitySource (design 08-activity, docs/plugins/activity-source.md): where the owner's activity events come from,
// such as the pages a browser saw. Selected by `plugins.activity_source`; optional, no default: left out, no source
// runs. A source never writes the store itself: it is started with a post function (src/activity/record.ts) and posts
// what it saw through it; the post drops each event the skip and allow lists refuse and stores the rest.

import type { ActivityKind } from "../interfaces/factory-store.js";

/** One event as a source saw it: the host it was on, what the source saw there, and when (ISO); its kind and the milliseconds spent when it has them. */
export interface PostedActivityEvent {
  host: string;
  url?: string;
  title?: string;
  at: string;
  kind?: ActivityKind;
  duration_ms?: number;
}

/** What a post did: how many events it stored, and how many it refused (a listed or bad host, or a bad time). An event already stored counts in neither. */
export interface PostResult {
  stored: number;
  skipped: number;
}

export type ActivityPost = (events: readonly PostedActivityEvent[]) => Promise<PostResult>;

export interface ActivitySource {
  /** The plugin name, stored as each event's `source`. */
  readonly name: string;
  /** Starts the source; it posts every event it sees through `post` until stop. */
  start(post: ActivityPost): Promise<void>;
  /** Stops it; it posts nothing more. */
  stop(): Promise<void>;
}
