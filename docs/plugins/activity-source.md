# ActivitySource

What it does: where the owner's activity events come from, such as the pages a browser saw (design [08-activity.md](../design/08-activity.md)). The interface (`src/activity/activity-source.ts`) has `name`, `start(post)` and `stop()`. A source never writes the store: it posts the events it sees (`{ host, url?, title?, at }`) through the post function it is started with, which drops each event the `activity.skip_hosts` and `activity.allow_hosts` lists refuse and stores the rest in `controller_activity_events`.

**Config.** The key is `plugins.activity_source`, one ActivitySource plugin name. The kind is optional with no default: leaving the key out selects no source, and nothing is posted. A name no plugin has fails startup with an error naming `ActivitySource`, `plugins.activity_source` and the available names.

**Integration.** ActivitySource is an integration (design 08-settings): the runtime `integrations` setting's `activity_source` entry names the source that is on, and wins over `plugins.activity_source`, which is the fallback when the entry is absent. `day.select-source` (POST `/api/v1/activity/sources/select`, owner, body `{"source": "chrome"}`, or `null` to remove the entry) writes it through the Settings write, and `day.sources` answers the on source (`selected`) and the registered names (`available`). Every reader takes it on the next request, with no restart.

```jsonc
"activity": { "retention_days": 30, "skip_hosts": ["bank.example"], "allow_hosts": [] }
```

## Plugins

- `chrome`: the Chrome browser extension. The extension posts the pages it saw to `activity.ingest` by itself, so the factory side starts nothing: its `start` and `stop` post nothing and run no timers (`src/activity/chrome-source.ts`). Select it, then pair it (below). The extension fetches the skip and allow lists by posting its token with `events: []`; the answer is `{ stored: 0, skipped: 0, skip_hosts, allow_hosts }`.
  - Enable: `"plugins": { "activity_source": "chrome", ... }`. Secrets: none. Settings: `activity.skip_hosts`, `activity.allow_hosts`, `activity.retention_days`.

## Enable a source

1. Turn it on with `day.select-source` (`{"source": "chrome"}`), which takes effect on the next request; or set `plugins.activity_source` in `factory.config.json` and restart.
2. Check `day.sources`: `selected` names it.
3. On Settings > Integrations > Activity, press Pair and confirm. The dialog shows the source's pairing token once; it is not stored, only its hash. Pairing again makes a new token and replaces the old one.
4. Paste the token into the source. It posts its events to `activity.ingest` (POST `/api/v1/activity/ingest`, from localhost only) with that token; each answer carries the skip and allow lists, so posting `events: []` fetches them.

## Disable a source

- **Turn it off.** Turn its switch off on Settings > Integrations > Activity (`day.set-source`). Its posts then get 403 and nothing is stored; turn it on again to resume, with the same token.
- **Remove it.** Call `day.select-source` with `null` to remove the integrations entry, and leave `plugins.activity_source` out of `factory.config.json` (that edit needs a restart): no source is on, and pairing and posting answer 404.

To switch back: remove the integrations entry (`day.select-source` with `null`) and leave `plugins.activity_source` out.
