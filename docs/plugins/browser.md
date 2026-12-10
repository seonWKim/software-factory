# Browser

What it does: the web browser a build agent's Browser tool and the `browser.read` capability open pages in (design [05-browser.md](../design/05-browser.md)). The interface (`BrowserBackend`, `src/interfaces/browser.ts`) opens one page in a fresh profile under the run folder, reads its text, saves a screenshot inside the run folder and closes it, over plain values only. Routing and the site policy (`src/browser/routing.ts`) run before any backend: only http and https URLs open, and a write (a form submit, or any request that is not GET or HEAD) goes only to localhost and the `browser.allow` hosts.

**Config.** The block is top-level `browser` in `factory.config.json`, not under `plugins`:

- `browser.backend`: one Browser plugin name. The kind is optional with no default: leaving the key out (or `none`) selects no backend, offers no Browser tool, and `browser.read` answers 404. A name no plugin has fails startup with an error naming `Browser`, `browser.backend` and the available names.
- `browser.allow`: the host names, besides localhost, whose pages may write, default empty. An entry covers its host and every subdomain: `example.com` also covers `*.example.com`. A value that is not a list of host names, or another key in the block, fails startup.

```json
{ "browser": { "backend": "headless", "allow": ["staging.example.com"] } }
```

## Plugins

- `headless`: the installed Chrome, started headless and driven over the DevTools protocol by the factory's own driver (`src/impl/browser/headless.ts`, `devtools.ts`; no playwright-core). Each page gets a fresh profile folder under the run folder, removed when the page closes, so no cookie, cache or login outlives the run. Every request the page makes passes the site policy first; a refused one is dropped, never sent. Each step (start, load, read, screenshot) is cut off after 30 s of the injected Clock. It needs Google Chrome or Chromium installed (the macOS app, or on the PATH); tests use a fake and never start one.
  - Secrets: none.

Chrome for localhost and the allow list is planned (phase 2 of 05-browser), and writes to other sites after that (phase 3).

## Enable a plugin

1. Set `browser.backend` in `factory.config.json` to the plugin's name, and list any hosts besides localhost that may take writes in `browser.allow`.
2. Restart the factory, so the plugin is built.

A Browser plugin reads no credential.

## Switch back

Set `browser.backend` to `none`, or remove the `browser` block, and restart: no backend is built and no Browser tool is offered.
