// The Browser capability (design 05-browser, 09-api-registry): browser.read, the one way the dashboard, the chat and the
// CLI read a web page through the selected BrowserBackend, the same backend, routing and site policy as a build agent's
// Browser tool (src/worker/tools/browser.ts, src/browser/read-page.ts). Each call gets its own run folder, removed after
// it, so the backend's fresh profile goes with it. With browser.backend left out or `none` it refuses with 404.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserSetup, readPage } from "../../browser/read-page.js";
import type { PageRead } from "../../interfaces/factory-store.js";
import { type CapabilityCtx, declare, type Declared, type Refusal, refuse } from "../registry.js";
import { boolean, integer, nullable, object, oneOf, optional, string } from "../schema.js";
import { onSource, pairedSource } from "./activity.js";

declare module "../../ui/settings-api.js" {
  interface UiSettings {
    /** The selected BrowserBackend and browser.allow (design 05-browser); null or absent while browser.backend is none. */
    browser?: BrowserSetup | null;
  }
}

const SITES = ["local", "allowed", "other"] as const;
const PAGE_JOB = object({ id: string(), url: string(), queued_at: string() });

/** The claimed page read `id` the token's source holds, or the refusal: the token's, 404 for an unknown job, 409 for one it does not hold. */
async function heldRead(c: CapabilityCtx, token: string | undefined, id: string): Promise<{ source: string; read: PageRead } | Refusal> {
  const on = await onSource(c);
  if (typeof on !== "string") return on;
  const source = await pairedSource(c, token);
  if (typeof source !== "string") return source;
  const read = await c.d.store.getPageRead(id);
  if (read === null) return refuse(404, `No page read ${id}.`);
  if (read.status !== "claimed" || read.claimed_by !== source) return refuse(409, `The page read ${id} is ${read.status === "claimed" ? "claimed by another source" : read.status}.`);
  return { source, read };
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
  declare({
    id: "browser.pending-read", area: "browser",
    description: "Where a paired source polls for the next page read: its pairing token claims the oldest pending read queued within 30 seconds, once, for its source, "
      + "and answers it as a job (id, url, queued_at), or null when none is pending. Older pending reads fail. 401 for a missing or unknown token, 403 for a source turned off, 404 while plugins.activity_source is left out.",
    permission: "source", method: "POST", path: "/api/v1/browser/pending-read", input: object({ token: optional(string()) }),
    output: object({ job: nullable(PAGE_JOB) }),
    run: async (c, i) => {
      const on = await onSource(c);
      if (typeof on !== "string") return on;
      const source = await pairedSource(c, i.token);
      if (typeof source !== "string") return source;
      return { job: await c.d.store.claimPageRead(source) };
    },
  }),
  declare({
    id: "browser.pending-read-answer", area: "browser",
    description: "Where the source that claimed a page read answers it: its pairing token and the page as browser.read answers it (url, status, site and text). "
      + "401 for a missing or unknown token, 403 for a source turned off, 404 for an unknown read or while plugins.activity_source is left out, 409 for a read this source did not claim or one already answered or failed.",
    permission: "source", method: "POST", path: "/api/v1/browser/pending-read/:id/answer",
    input: object({ id: string(), token: optional(string()), url: string(), status: nullable(integer()), site: oneOf(SITES), text: string() }),
    output: object({ recorded: boolean() }),
    run: async (c, i) => {
      const held = await heldRead(c, i.token, i.id);
      if ("status" in held) return held;
      const answer = JSON.stringify({ url: i.url, status: i.status, site: i.site, text: i.text });
      return (await c.d.store.answerPageRead(i.id, held.source, answer)) ? { recorded: true } : refuse(409, `The page read ${i.id} is no longer claimed by this source.`);
    },
  }),
  declare({
    id: "browser.pending-read-fail", area: "browser",
    description: "Where the source that claimed a page read fails it: its pairing token and the reason. "
      + "401 for a missing or unknown token, 403 for a source turned off, 404 for an unknown read or while plugins.activity_source is left out, 409 for a read this source did not claim or one already answered or failed.",
    permission: "source", method: "POST", path: "/api/v1/browser/pending-read/:id/fail",
    input: object({ id: string(), token: optional(string()), reason: string() }),
    output: object({ recorded: boolean() }),
    run: async (c, i) => {
      const held = await heldRead(c, i.token, i.id);
      if ("status" in held) return held;
      return (await c.d.store.failPageRead(i.id, held.source, i.reason)) ? { recorded: true } : refuse(409, `The page read ${i.id} is no longer claimed by this source.`);
    },
  }),
];
