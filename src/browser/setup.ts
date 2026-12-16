// Which browser backend the factory runs (design 05-browser), built once by compose.ts from `browser.backend` and
// `browser.allow`: the worker's Browser tool gets its page reader, browser.read the setup itself.

import { browserConfig } from "../core/config.js";
import type { EgressScanner } from "../shared/egress-scanner.js";
import type { Loaded } from "../load-config.js";
import type { Contexts } from "../plugin-api.js";
import type { createPlugin } from "../plugins.js";
import { type BrowserSetup, type PageAsk, type PageRead, readPage } from "./read-page.js";

/**
 * The selected BrowserBackend, the egress scanner each requested URL passes, the `browser.allow` hosts and the
 * dashboard's port (`ui.port`, which no page reaches; compose reads it, as an engine imports no root file), or null
 * while `browser.backend` is left out or `none`.
 */
export async function selectBrowser(loaded: Pick<Loaded, "plugins" | "registry" | "file">, ctx: Contexts["browser"], create: typeof createPlugin, scanner: EgressScanner, dashboardPort: number): Promise<BrowserSetup | null> {
  const name = loaded.plugins.browser;
  if (name === undefined) return null;
  const backend = await create(loaded.registry, "browser", name, ctx);
  return { backend, scanner, allow: browserConfig(loaded.file).allow, dashboard_port: dashboardPort };
}

/** One page read bound to `setup` (the Browser tool's), or null with no backend, so no Browser tool is offered. */
export function pageReader(setup: BrowserSetup | null): ((ask: PageAsk) => Promise<PageRead | { refused: string }>) | null {
  return setup === null ? null : (ask) => readPage(setup, ask);
}
