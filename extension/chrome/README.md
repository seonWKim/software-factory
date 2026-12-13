# Gongbang: the Chrome extension

A plain JavaScript Manifest V3 extension with no build step. It sends the pages you visit in Chrome (address, title,
when, and the event's kind) to your own factory on `localhost`, for My day, and on the sites you opt in, the steps you
take there (which control you used, never what you typed). Design: `docs/design/09-my-day.md`.

What it does and does not do:

- Records only `http` and `https` pages. Incognito tabs and windows, and every host on the factory's skip list (or off
  a non-empty allow list), are dropped in the browser before anything is queued, so they never leave it. The factory
  filters again on its side.
- Queues events in `chrome.storage.local` and posts them in batches to `POST /api/v1/activity/ingest` with the pairing
  token. While the factory is down it keeps up to 500 events (the oldest dropped first) and retries later, backing off.
- Asks for the `tabs`, `tabGroups`, `storage`, `alarms` and `scripting` permissions and the `http://localhost/*` host permission.
  Every other `http` and `https` site is an optional permission: the extension has none until you press **Allow** for an
  opted-in site in the popup. It has no static content script; it runs code inside a page only on the sites you opted
  in and allowed (see Steps).

## Before you start

The factory must have the Chrome source on: set `plugins.activity_source` to `"chrome"` in `factory.config.json`, and
run the dashboard (`npm run factory -- ui`, by default on port 4310).

## Load it unpacked

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this folder, `extension/chrome/`.
4. Pin **Gongbang** from the extensions menu so its badge shows.

## Pair it

1. In the dashboard, open **Settings > My day** (Settings > Integrations > Activity) and press **Pair**. Copy the token;
   it is shown once.
2. Click the **Gongbang** icon in Chrome, paste the token, keep the factory address (`http://localhost:4310` unless you
   changed `ui.port`) and press **Pair**. The extension checks the token by posting an empty batch to the intake.
3. The popup shows **Paired**. **Not connected** means the token was refused or the factory did not answer: pair again.

The skip, allow and opt-in lists come with every intake answer; the extension fetches them at pairing and every 30
minutes.

## Steps

Steps are what you do on a page: a click on a control, a field you changed, an option you picked, a form you sent.
They are recorded only on the sites you name in Settings > Integrations > Activity (the opt-in list, empty by default).

1. Add a site to the opt-in list in the dashboard.
2. The extension fetches the list at pairing and every 30 minutes. Open the popup: under **Steps**, press **Allow** next
   to the site and accept Chrome's prompt. From then on that site (and the sites under it) runs the extension's
   content script; no other site does.

What a step holds: the page address, the time, the action (`click`, `input`, `submit` or `select`), the control's role
(such as `button` or `textbox`) and its name (its `aria-label`, its label's text, or a button's or link's own text, at
most 80 characters), and its order on the page.

What it never reads or sends: what you type, a field's or a select's value, the text inside a field, or anything from
a password field (which gives no step at all). Nothing is recorded in incognito or while paused. Steps are queued and
sent like the pages, to `POST /api/v1/activity/steps`.

Remove a site from the opt-in list and it loses the content script at the next list refresh (a tab already open on it
stops being recorded at once and loses the script when it reloads). To take back the site access itself, use the
extension's **Site access** in `chrome://extensions`.

## Runs

When you confirm an automation run in the factory, the extension plays it in your own Chrome. While its service worker
is awake it asks the factory for a confirmed run every 10 seconds (`POST /api/v1/automation/pending`), and a `run-poll` alarm every 30 seconds wakes a sleeping worker to ask once, and opens each
run in a new background tab of its own: it never uses, closes or navigates one of your tabs, and never runs in
incognito. Each click or submit step finds its control by role and name, waits at most 10 seconds for the page to load
or go quiet, and reports how it went. A run stops, with the reason, when you pause the extension, when the extension has
no access to the site (press **Allow** under Steps first), or when a control is not on the page. Steps that type or pick
a value are not run yet. The run's tab stays open when it ends.

## Agent tab group

While a desktop (computer-use) run works in Chrome, the tabs it creates or focuses sit in a blue tab group titled
**Gongbang**, so you can tell which tab the agent uses. When the run ends (done, failed or cancelled), or once its end
time passes, the tabs are ungrouped and stay open. The extension reads `POST /api/v1/computer/agent-active` with its
pairing token every 30 seconds (Chrome's shortest alarm); a tab event groups a tab at once. The answer holds only
`since` and `ends_at`, no ids and no goal text, and is active only while Google Chrome is the run's front app. This
needs the `tabGroups` permission and only the tabs of a run: tabs you open by hand outside a run are never grouped. It is
off while the extension is not paired: nothing is read and the run works as before.

## Pause

Press **Pause** in the popup. While paused nothing is recorded or sent, pages or steps, and the icon's badge shows `paused`. Press
**Resume** to start again; events queued before the pause are sent then.

## Remove it

1. Open `chrome://extensions` and click **Remove** on **Gongbang**. Chrome deletes its stored token and queue with it.
2. To stop the factory taking posts from that token too, turn the source off in Settings > My day, or pair again to
   replace the token.

Events already sent stay in the factory until `activity.retention_days`, or until you clear them (Clear activity in
Settings, or `npm run factory -- day clear`).
