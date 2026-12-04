# My day: the Chrome extension

A plain JavaScript Manifest V3 extension with no build step. It sends the pages you visit in Chrome (address, title,
when, and the event's kind) to your own factory on `localhost`, for My day. Design: `docs/design/09-my-day.md`.

What it does and does not do:

- Records only `http` and `https` pages. Incognito tabs and windows, and every host on the factory's skip list (or off
  a non-empty allow list), are dropped in the browser before anything is queued, so they never leave it. The factory
  filters again on its side.
- Queues events in `chrome.storage.local` and posts them in batches to `POST /api/v1/activity/ingest` with the pairing
  token. While the factory is down it keeps up to 500 events (the oldest dropped first) and retries later, backing off.
- Asks for the `tabs`, `storage` and `alarms` permissions and the `http://localhost/*` host permission only. It has no
  content scripts and reads nothing inside a page.

## Before you start

The factory must have the Chrome source on: set `plugins.activity_source` to `"chrome"` in `factory.config.json`, and
run the dashboard (`npm run factory -- ui`, by default on port 4310).

## Load it unpacked

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this folder, `extension/chrome/`.
4. Pin **My day** from the extensions menu so its badge shows.

## Pair it

1. In the dashboard, open **Settings > My day** (Settings > Integrations > Activity) and press **Pair**. Copy the token;
   it is shown once.
2. Click the **My day** icon in Chrome, paste the token, keep the factory address (`http://localhost:4310` unless you
   changed `ui.port`) and press **Pair**. The extension checks the token by posting an empty batch to the intake.
3. The popup shows **Paired**. **Not connected** means the token was refused or the factory did not answer: pair again.

The skip and allow lists come with every intake answer; the extension fetches them at pairing and every 30 minutes.

## Pause

Press **Pause** in the popup. While paused nothing is recorded or sent, and the icon's badge shows `paused`. Press
**Resume** to start again; events queued before the pause are sent then.

## Remove it

1. Open `chrome://extensions` and click **Remove** on **My day**. Chrome deletes its stored token and queue with it.
2. To stop the factory taking posts from that token too, turn the source off in Settings > My day, or pair again to
   replace the token.

Events already sent stay in the factory until `activity.retention_days`, or until you clear them (Clear activity in
Settings, or `npm run factory -- day clear`).
