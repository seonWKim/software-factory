# 5. Browser: build agents' web pages

- **One browser capability, behind a BrowserBackend port, with routing and a site policy; phase 1 runs every page headless (decision added 2026-12-11, wi_1c9ac6d4, phase 1 of 4 of local-task-tk_92f95c0f; current; replaces nothing).** Before it, the only web read a build agent had was Browse, which GETs one owner-set URL as text and follows no redirect, so an agent could not open a local app or research a site.
  - **Port.** `BrowserBackend` (`src/interfaces/browser.ts`) opens one page in a fresh profile under the run folder and answers an open page: its final URL and HTTP status, `text()`, `screenshot(path)` and `close()`. Plain values only. The backend asks the site policy for every request the page makes and drops a refused one.
  - **Selection.** The kind `browser` (`src/plugins.ts`, interface `Browser`) is optional and selected by the top-level `browser.backend` key, not under `plugins`: left out or `none`, nothing is built, no Browser tool is offered and `browser.read` answers 404. `browser.allow` lists the hosts, besides localhost, that may take writes; default empty. Both are checked at startup like the `computer` block (`browserProblems`, `src/core/config.ts`). See [plugins/browser.md](../plugins/browser.md).
  - **Routing table** (`src/browser/routing.ts`, pure functions, no I/O):

    | Site | Browser | Writes |
    |---|---|---|
    | localhost, `*.localhost`, 127.0.0.0/8, ::1 | headless (Chrome from phase 2) | allowed |
    | a host on `browser.allow` (exact, any case) | headless (Chrome from phase 2) | allowed |
    | any other http or https site | headless | refused (until phase 3) |
    | any other scheme, or a URL with credentials | refused | — |

    A write is any request that is not GET or HEAD, or a form submit. A page may never load a `file:` URL.
  - **Headless backend** (`src/impl/browser/headless.ts`, plugin `headless`): playwright-core's Chromium on a persistent profile made with `mkdtemp` under the run folder and removed when the page closes, whatever happens (close is safe to call twice), so no cookie, cache or login outlives the run. A screenshot path outside the run folder is refused before the backend runs and again by the backend. Each step (start, load, read, screenshot) is cut off after 30 s of the injected Clock, so tests fake time; tests use a fake launcher and never start a browser or reach the network.
  - **One read, three callers.** `readPage` (`src/browser/read-page.ts`) routes, applies the site policy, opens, reads, optionally screenshots and closes. The Browser tool (`src/worker/tools/browser.ts`, named Browser, not Browse) calls it with the agent's run folder; `toolsFor` (`src/worker/tools/index.ts`) adds it after the fixed `TOOLS` only when a backend is selected. The `browser.read` capability (`src/api/capabilities/browser.ts`, owner only) calls it with a temporary run folder removed after the call, so the dashboard, the chat and the CLI share it. Browse, `schedule.browse`, `GRANT_TOOLS` and the chrome_extension StepBrowser are unchanged.
  - **Not built yet.** Phase 1 declares the tool and the capability; building the selected backend at startup and handing the Browser tool to the implement role's runner (`src/compose.ts`, `src/worker/`, the runner's tool bridge) is the next item. Phase 2 adds Chrome for localhost and the allow list; phase 3 allows writes to other sites.
- Replaced decisions of this topic: none yet.
