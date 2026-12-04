// The chrome activity source (design 08-activity, docs/plugins/activity-source.md): the browser extension posts the
// pages it saw to activity.ingest by itself, with its pairing token, so the factory side starts nothing. Selecting it
// as plugins.activity_source turns on pairing and the intake; start and stop post nothing and run no timers.

import type { ActivityPost, ActivitySource } from "./activity-source.js";

export class ChromeActivitySource implements ActivitySource {
  readonly name = "chrome";

  async start(_post: ActivityPost): Promise<void> {}

  async stop(): Promise<void> {}
}
