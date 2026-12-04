# Computer

What it does: the owner's desktop as `computer.run` acts on it (design [05-computer-use.md](../design/05-computer-use.md)). The interface (`src/interfaces/computer.ts`) has `screenshot`, `click`, `type`, `key`, `scroll`, `move`, `listApps` and `focusApp`, over plain values only. A plugin only acts: the run loop (`src/computer/computer-run.ts`) shows the plan first, waits for the owner's one Confirm, checks the skip list before each action and sends every screenshot and typed text through the egress scanner.

**Config.** The key is `plugins.computer`, one Computer plugin name. The kind is optional with no default: leaving the key out (or `none`) selects no plugin, and `computer.run` answers 404 with a reason naming `plugins.computer`. A name no plugin has fails startup with an error naming `Computer`, `plugins.computer` and the available names.

**Banks.** `computer.banks` in `factory.config.json` is the list of bank names for the skip list, default empty: while the window in front has a title that names one (case-insensitive), `computer.run` stops with a reason. Mail, Messages, Keychain Access, 1Password and Bitwarden stop it with or without the list. A value that is not a list of names, or another key in the `computer` block, fails startup.

```json
{ "computer": { "banks": ["Acme Bank"] } }
```

## Plugins

None yet. Phase 2 adds a macOS plugin (screenshots with `screencapture`, synthetic input). Until then `computer.run` refuses on every machine, and the tests run the shared contract over a fake with no screen.

## Enable a plugin

1. Set `plugins.computer` in `factory.config.json` to the plugin's name.
2. Restart the factory, so the plugin is built.
3. Call `computer.run` (POST `/api/v1/computer/run`) with the actions and no `confirm`: it answers the plan. Call it again with `confirm: true` to run it.

Secrets: none. A Computer plugin reads no credential; the OS asks the owner for its own permissions (screen recording, accessibility).

## Disable it

Leave `plugins.computer` out of `factory.config.json` (or set it to `none`) and restart: no plugin is built and `computer.run` refuses.

## Add an OS plugin

Add a descriptor under `src/impl/computer/` whose class implements `Computer` and takes only the config (`BaseContext`). Its own test runs `computerContract` from `src/computer/computer-contract.ts` over a real desktop; `npm test` keeps running it over the fake only. The plugin never scans, never checks the skip list and never claims the run slot: the run loop does each.

To switch back: leave `plugins.computer` out.
