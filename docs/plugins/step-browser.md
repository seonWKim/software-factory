# StepBrowser

What it does: plays back the recorded steps of an accepted suggestion once the owner presses Confirm on its confirm card (design [08-schedules-actions.md](../design/08-schedules-actions.md)). The interface (`src/interfaces/step-browser.ts`) has one call, `run({ run_id, steps, values, signal? })`: Confirm has already queued the run as one pending run (`run_id`) and hands the plugin its checked steps, in order, and the owner's values by step number for each input or select. It resolves `{ claimed: true }` when a paired source claimed the pending run, which `automation.run` answers as state `running`; `claimed` false answers 409 with the reason. Core launches no browser.

**Browser.** The steps run in the owner's own Chrome, through the extension, with their logins and history intact (the owner's answer, 2026-12-04); each run still waits for Confirm. No throwaway profile folder is made or passed: that rule was dropped (design History).

**Context.** The plugin gets `BaseContext` plus the store (the pending run a paired source claims), the clock (times the wait for a claim) and the owner's chat (`AutomationChat`, for the result of a run nothing claimed), from compose through `selectStepBrowser`. Until wi_805e builds the owner's chat, compose passes `NO_AUTOMATION_CHAT`, which is down, so the result post is lost; the run still ends failed.

**Guards.** The plugin never sees a refused step: before any hand-off every step passes BrowseSteps (`src/core/tools/browse-steps.ts`), the browse guards (an http or https page, no credentials in its URL), the secret rule (a password, token, code or card field is never typed; a verification, auth, 2FA or bare "Code" field counts, a postal, promo or country code does not), a value for every input or select, and the egress scanner on the step and its value. One refused step answers 409 naming its step number, and `run` is not called.

**Config.** The key is `plugins.step_browser`, one StepBrowser plugin name. The kind is optional with no default: leaving the key out selects none, and Confirm stops with the reason "no step browser is selected (plugins.step_browser), so nothing ran". Confirm also needs `plugins.activity_source`, whose paired extension claims the run: with it left out, Confirm answers 409 with a reason naming that key. Either way nothing is queued. A selected name is built on each Confirm only, in the process that answers `automation.run`. A name no plugin has fails startup with an error naming `StepBrowser`, `plugins.step_browser` and the available names.

## Plugins

- `chrome_extension`: in `src/impl/step-browser/`. The steps run in the owner's own Chrome, played back by the paired extension of `plugins.activity_source`, which claims the pending run through the pending-run routes. The plugin launches nothing: Confirm has already queued the run with its steps and the values typed at Confirm, and `run` polls that run in the store every second on the injected Clock for up to 30 seconds. A run a source claimed answers `claimed: true` at once. A run still pending after 30 seconds is finished failed with the reason "no extension claimed this run within 30 seconds" through the store's `failPendingRun` (it changes only a pending run, and clears its typed values), its result is posted once to the owner's chat under `automation:<held write id>:result` with the reason and no buttons, and `run` answers `claimed: false`. A second call on a run that already ended posts nothing and changes nothing; an aborted signal stops the wait at once, posting nothing and changing no run.
  - Enable: `"plugins": { "step_browser": "chrome_extension", "activity_source": "chrome", ... }`. Secrets: none.

Tests use the fake step browser in `tests/helpers/fakes/step-browser.ts`, which records each run's steps and values.

To switch back: leave `plugins.step_browser` out; Confirm then stops with the reason and queues nothing.
