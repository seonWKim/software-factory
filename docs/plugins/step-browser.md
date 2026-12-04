# StepBrowser

What it does: plays back the recorded steps of an accepted suggestion once the owner presses Confirm on its confirm card (design [08-schedules-actions.md](../design/08-schedules-actions.md)). The interface (`src/interfaces/step-browser.ts`) has one call, `open({ profile_dir })`, which starts a browser on that folder and answers a session: `step(step, value)` does one recorded step (click, input, submit or select on a control by its role and name, opening its page first), `screenshot()` gives the page as a PNG, and `close()` ends the browser.

**Profile.** The run (`src/core/automation-run.ts`) makes a new empty folder for each run and removes it after. A plugin starts its browser on that folder only, never on the owner's own browser profile, and keeps nothing after `close`.

**Guards.** The plugin never sees a refused step: each step first passes BrowseSteps (`src/core/tools/browse-steps.ts`), the browse guards (an http or https page, no credentials in its URL), the secret rule (a password, token, code or card field is never typed; a verification, auth, 2FA or bare "Code" field counts, a postal, promo or country code does not), a value for every input or select, and the egress scanner on the step and its value.

**Config.** The key is `plugins.step_browser`, one StepBrowser plugin name. The kind is optional with no default: leaving the key out selects none, and Confirm stops with the reason "no step browser is selected (plugins.step_browser), so nothing ran". A selected name is built on each Confirm only, in the process that answers `automation.run`. A name no plugin has fails startup with an error naming `StepBrowser`, `plugins.step_browser` and the available names.

## Plugins

None is registered yet. Tests use the fake step browser in `tests/helpers/fakes/step-browser.ts`.

To switch back: leave `plugins.step_browser` out.
