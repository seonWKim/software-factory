# PathChooser

What it does: opens the owner's OS chooser for a folder or a file, for the declared capability `system.choose-path` (POST `/api/v1/system/choose-path`, permission owner, `src/api/capabilities/system.ts`). The interface (`src/path-chooser/path-chooser.ts`) has one call, `choose({ kind, start? })`: `kind` is `folder` or `file`, `start` an absolute folder the dialog opens in. It answers `{ path }` with the picked absolute path, `{ cancelled: true }` when the owner cancels, or `{ unsupported: true }` when this host has no chooser.

**One dialog at a time.** While a dialog is open, another `system.choose-path` answers 409 busy and the plugin is not called. The guard is in-process (`chooseOne`), which is fine: one dialog belongs to one desktop, and the process that answers the capability opens it.

**Input.** A `kind` other than `folder` or `file` answers 400, as does a `start` that is not an absolute path; no dialog opens.

**Config.** The key is `plugins.path_chooser`, one PathChooser plugin name. The kind is optional with no default: leaving the key out selects none, and `system.choose-path` answers `{ unsupported: true }`. The plugin is built once at startup, in the process that serves the dashboard (compose.ts). A name no plugin has fails startup with an error naming `PathChooser`, `plugins.path_chooser` and the available names.

## Plugins

- `macos`: in `src/path-chooser/` (`macos-chooser.ts`). Runs `osascript` through `execFile` with one constant AppleScript (`choose folder` or `choose file`); the kind and the start folder go in its argv, never in the script text. The printed POSIX path becomes `{ path }`; a user cancel (AppleScript error -128) becomes `{ cancelled: true }`; any other failure is an error. A start that is not an existing folder is ignored. A dialog nobody answers closes after 10 minutes. Off macOS it answers `{ unsupported: true }` and runs nothing.
  - Enable: `"plugins": { "path_chooser": "macos", ... }`. Secrets: none.
- `unsupported`: always answers `{ unsupported: true }` and opens nothing.
  - Enable: `"plugins": { "path_chooser": "unsupported", ... }`. Secrets: none.

Tests use fakes only (`tests/path-chooser.test.ts`): a fake chooser for the capability, and a mocked `node:child_process` for the macOS plugin, so no osascript runs.

To switch back: leave `plugins.path_chooser` out; `system.choose-path` then answers `{ unsupported: true }`.
