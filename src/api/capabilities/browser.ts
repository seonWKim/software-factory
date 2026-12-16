// The Browser capability (design 05-browser, 09-api-registry): browser.read, the one way the dashboard, the chat and the
// CLI read a web page through the selected BrowserBackend, the same backend, routing and site policy as a build agent's
// Browser tool (src/worker/tools/browser.ts, src/browser/read-page.ts). Each call gets its own run folder, removed after
// it, so the backend's fresh profile goes with it. With browser.backend left out or `none` it refuses with 404.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserSetup, readPage } from "../../browser/read-page.js";
import { declare, type Declared, refuse } from "../registry.js";
import { integer, nullable, object, oneOf, string } from "../schema.js";

declare module "../../ui/settings-api.js" {
  interface UiSettings {
    /** The selected BrowserBackend and browser.allow (design 05-browser); null or absent while browser.backend is none. */
    browser?: BrowserSetup | null;
  }
}

export const BROWSER: readonly Declared[] = [
  declare({
    id: "browser.read", area: "browser",
    description: "Open one http or https page in the selected browser backend (headless until Chrome is added) and answer its final URL, its HTTP status, "
      + "its site (local for localhost, allowed for a browser.allow host, other for any other site) and its text. The page opens in a fresh profile that is removed after the call; "
      + "a write the page makes (a form submit, or any request that is not GET or HEAD) goes only to localhost and the browser.allow hosts, and is dropped elsewhere. "
      + "A page off localhost and the allow list sends nothing to localhost, a private address or an allow-list host; WebSockets go only to localhost and the allow list. "
      + "400 for a URL that is not http or https, carries credentials or text the egress scanner flags, or is, redirects to or resolves to a private, link-local or metadata address off the allow list; 403 for anyone but the owner, 404 while browser.backend is none.",
    permission: "owner", method: "POST", path: "/api/v1/browser/read",
    input: object({ url: string() }),
    output: object({ url: string(), status: nullable(integer()), site: oneOf(["local", "allowed", "other"] as const), text: string() }),
    run: async (c, i) => {
      const browser = c.d.settings?.browser ?? null;
      if (browser === null) return refuse(404, "No browser backend is selected: set browser.backend.");
      const run_dir = await mkdtemp(join(tmpdir(), "sf-browser-"));
      try {
        const read = await readPage(browser, { url: i.url, run_dir });
        return "refused" in read ? refuse(400, read.refused) : { url: read.url, status: read.status, site: read.site, text: read.text };
      } finally {
        await rm(run_dir, { recursive: true, force: true });
      }
    },
  }),
];
