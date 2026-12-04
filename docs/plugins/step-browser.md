# StepBrowser

What it does: plays back the recorded steps of an accepted suggestion once the owner presses Confirm on its confirm card (design [08-schedules-actions.md](../design/08-schedules-actions.md)). The interface (`src/interfaces/step-browser.ts`) has one call, `run({ run_id, steps, values, signal? })`: Confirm has already queued the run as one pending run (`run_id`) and hands the plugin its checked steps, in order, and the owner's values by step number for each input or select. It resolves `{ claimed: true }` when a paired source claimed the pending run, which `automation.run` answers as state `running`; `claimed` false answers 409 with the reason. Core launches no browser.

**Browser.** The steps run in the owner's own Chrome, through the extension, with their logins and history intact (the owner's answer, 2026-12-04); each run still waits for Confirm. No throwaway profile folder is made or passed: that rule was dropped (design History).

**Context.** The plugin gets `BaseContext` plus the store (the pending run a paired source claims) and the clock, from compose through `selectStepBrowser`.

**Guards.** The plugin never sees a refused step: before any hand-off every step passes BrowseSteps (`src/core/tools/browse-steps.ts`), the browse guards (an http or https page, no credentials in its URL), the secret rule (a password, token, code or card field is never typed; a verification, auth, 2FA or bare "Code" field counts, a postal, promo or country code does not), a value for every input or select, and the egress scanner on the step and its value. One refused step answers 409 naming its step number, and `run` is not called.

**Config.** The key is `plugins.step_browser`, one StepBrowser plugin name. The kind is optional with no default: leaving the key out selects none, and Confirm stops with the reason "no step browser is selected (plugins.step_browser), so nothing ran". Confirm also needs `plugins.activity_source`, whose paired extension claims the run: with it left out, Confirm answers 409 with a reason naming that key. Either way nothing is queued. A selected name is built on each Confirm only, in the process that answers `automation.run`. A name no plugin has fails startup with an error naming `StepBrowser`, `plugins.step_browser` and the available names.

## Plugins

None is registered yet. Tests use the fake step browser in `tests/helpers/fakes/step-browser.ts`, which records each run's steps and values.

To switch back: leave `plugins.step_browser` out.
