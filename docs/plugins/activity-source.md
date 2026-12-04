# ActivitySource

What it does: where the owner's activity events come from, such as the pages a browser saw (design [08-activity.md](../design/08-activity.md)). The interface (`src/activity/activity-source.ts`) has `name`, `start(post)` and `stop()`. A source never writes the store: it posts the events it sees (`{ host, url?, title?, at }`) through the post function it is started with, which drops each event the `activity.skip_hosts` and `activity.allow_hosts` lists refuse and stores the rest in `controller_activity_events`.

**Config.** The key is `plugins.activity_source`, one ActivitySource plugin name. The kind is optional with no default: leaving the key out selects no source, and nothing is posted. A name no plugin has fails startup with an error naming `ActivitySource`, `plugins.activity_source` and the available names.

```jsonc
"activity": { "retention_days": 30, "skip_hosts": ["bank.example"], "allow_hosts": [] }
```

## Plugins

None yet: phase 1 of local-task-tk_eae21a62 adds the interface, the store and the capabilities only. Tests use a fake source.

## Enable a source

1. Set `plugins.activity_source` in `factory.config.json` to the source's plugin name.
2. Restart the factory, so the source is selected.
3. On Settings > Integrations > Activity, press Pair and confirm. The dialog shows the source's pairing token once; it is not stored, only its hash. Pairing again makes a new token and replaces the old one.
4. Paste the token into the source. It posts its events to `activity.ingest` (POST `/api/v1/activity/ingest`, from localhost only) with that token.

## Disable a source

- **Turn it off.** Turn its switch off on Settings > Integrations > Activity (`day.set-source`). Its posts then get 403 and nothing is stored; turn it on again to resume, with the same token.
- **Remove it.** Leave `plugins.activity_source` out of `factory.config.json` and restart: no source runs, and pairing and posting answer 404.

To switch back: leave `plugins.activity_source` out.
