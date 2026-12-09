# Computer

What it does: the owner's desktop as `computer.run` acts on it (design [05-computer-use.md](../design/05-computer-use.md)). The interface (`src/interfaces/computer.ts`) has `screenshot`, `click`, `type`, `key`, `scroll`, `move`, `listApps` and `focusApp`, over plain values only. A plugin only acts: the run loop (`src/computer/computer-run.ts`) shows the plan first, waits for the owner's one Confirm, checks the skip list before each action and sends every screenshot and typed text through the egress scanner.

**Config.** The key is `plugins.computer`, one Computer plugin name. The kind is optional with no default: leaving the key out (or `none`) selects no plugin, and `computer.run` answers 404 with a reason naming `plugins.computer`. A name no plugin has fails startup with an error naming `Computer`, `plugins.computer` and the available names.

**Banks.** `computer.banks` in `factory.config.json` is the list of bank names for the skip list, default empty: while the window in front has a title that names one (case-insensitive), `computer.run` stops with a reason. Mail, Messages, Keychain Access, 1Password and Bitwarden stop it with or without the list. A value that is not a list of names, or another key in the `computer` block, fails startup.

```json
{ "computer": { "banks": ["Acme Bank"] } }
```

## Plugins

`macos` is the only Computer plugin today; Windows and Linux are planned, see their path in [05-computer-use.md](../design/05-computer-use.md).

- `macos`: macOS only (`src/computer/plugins/macos/`), no npm dependency. Screenshots with `screencapture` of the main display, resampled with `sips` to the display's logical points, so a screenshot's pixels are the points `click`, `move` and `scroll` take (a Retina image is half its native width and height); a point off the main display is refused. Clicks, scrolls (in pixels; positive `dy` scrolls down, positive `dx` right), keys (letters by their US-layout position) and Unicode typing are CGEvents posted from one fixed JXA script run with `osascript`; apps come from NSWorkspace (the regular apps, one per name) and each front window's title from the window list ('' when it has none or Screen Recording is off). `focusApp` waits up to 1.5 s for the app to come to the front. Every call runs a fixed program with an argument array and no shell; typed text and app names travel in environment variables, never in script source or arguments.
  - Secrets: none.
  - **Overlay.** While a desktop run drives, a ring in the accent colour (`#2C6A5C` in light mode, `#8CCDBB` in dark) follows the pointer, so the owner can tell the agent is in control. Clicks go through it, and the system pointer and macOS settings are never changed. A helper process (`osascript`, `src/computer/plugins/macos/overlay.ts`) draws it from the moment the run holds the run slot until the run ends (done, failed or stopped), the run's lease ends, or the factory process is gone; it goes with the helper, so a crashed run leaves nothing on screen. A refused run (another run active, a missing permission, off macOS) never shows it. Nothing to configure.
  - **Permissions.** It needs Accessibility (to click and type) and Screen Recording (to take screenshots and read window titles), turned on in System Settings > Privacy & Security > Accessibility, and > Screen Recording (called Screen & System Audio Recording on macOS 15 and later). Both belong to the app that runs the factory (Terminal, iTerm, cmux or the Gongbang desktop app), not to node or osascript: turn them on there, quit and reopen that app, and restart the factory. A missing one never stops the factory from starting: the build logs which is missing and opens nothing. `computer.run` then stops at the first action that needs it (every action but `list_apps`), naming each missing permission and its pane, and opens System Settings at the first missing pane, once per refused run. Off macOS the plugin refuses to build, so startup fails naming it: leave `plugins.computer` out there.
  - **Check it on a real desktop.** `npm run build && node scripts/computer-check.mjs --plugin macos --read-only` takes a screenshot and lists the apps; `--yes` instead of `--read-only` runs the whole shared contract: it moves the pointer, clicks and right-clicks the screen's centre, scrolls, types `hello`, presses return and switches apps. Without either flag it refuses to act. A missing permission stops it at the first screenshot, naming the pane. `npm test` runs the contract over a fake exec only (`tests/computer-macos.test.ts`) and never touches the real screen or System Settings.

## Enable a plugin

1. Set `plugins.computer` in `factory.config.json` to the plugin's name.
2. Restart the factory, so the plugin is built.
3. Call `computer.run` (POST `/api/v1/computer/run`) with the actions and no `confirm`: it answers the plan. Call it again with `confirm: true` to run it.

A Computer plugin reads no credential; the OS permissions it needs are the plugin's to check (see `macos` above).

## Disable it

Leave `plugins.computer` out of `factory.config.json` (or set it to `none`) and restart: no plugin is built and `computer.run` refuses.

## Add an OS plugin

Add a descriptor under `src/computer/plugins/<os>/` whose class implements `Computer` and takes only the config (`BaseContext`). Its own test runs `computerContract` from `src/computer/computer-contract.ts` over a fake of its OS calls, and `scripts/computer-check.mjs` runs the same contract over a real desktop; `npm test` never touches a real screen. A missing OS permission refuses the action, not the build, so the factory still starts. The plugin never scans, never checks the skip list and never claims the run slot: the run loop does each.

To switch back: leave `plugins.computer` out.
