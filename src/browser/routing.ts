// Browser routing and site policy (design 05-browser): pure functions, no I/O. Routing picks which browser opens a URL;
// the site policy says whether a request may write. The routing table, until phase 2 adds Chrome:
//
//   site                          browser    writes
//   localhost (and loopback)      headless   allowed
//   a host on browser.allow       headless   allowed
//   any other http or https site  headless   refused (until phase 3)
//   anything else (file:, ftp:)   refused
//
// A write is any request that is not GET or HEAD, or a form submit.

import type { BrowserRequest } from "../interfaces/browser.js";

/** The browsers a route can pick. Phase 2 adds Chrome for localhost and the allow list. */
export type BrowserKind = "headless";

/** Where a URL's host stands: the owner's own machine, a host on browser.allow, or any other site. */
export type Site = "local" | "allowed" | "other";

export interface Route {
  browser: BrowserKind;
  site: Site;
  /** Whether requests to this site may write. */
  writes: boolean;
}

/** A URL's host without brackets or a trailing dot, in lower case. */
function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
}

/** localhost, a *.localhost name, 127.0.0.0/8 or ::1. */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(h) || h === "::1";
}

/** The site of `host`: local, on the allow list (an entry covers its host and every subdomain, any case), or other. */
export function siteOf(host: string, allow: readonly string[]): Site {
  if (isLocalHost(host)) return "local";
  const h = host.toLowerCase().replace(/\.$/, "");
  const covers = (entry: string) => {
    const a = entry.trim().toLowerCase().replace(/\.$/, "");
    return a !== "" && (h === a || h.endsWith(`.${a}`));
  };
  return allow.some(covers) ? "allowed" : "other";
}

/** The parsed http or https URL, or why it cannot be opened. */
function webUrl(raw: string): URL | { refused: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { refused: `Browser: ${JSON.stringify(raw)} is not a valid URL` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { refused: `Browser: only http and https URLs open, not ${url.protocol}` };
  if (url.username !== "" || url.password !== "") return { refused: "Browser: a URL may not carry credentials" };
  return url;
}

/** The route for opening `raw`, or why it is refused. */
export function routeUrl(raw: string, allow: readonly string[]): Route | { refused: string } {
  const url = webUrl(raw);
  if ("refused" in url) return url;
  const site = siteOf(hostOf(url), allow);
  return { browser: "headless", site, writes: site !== "other" };
}

/** A request that is not GET or HEAD, or a form submit. */
export function isWrite(request: BrowserRequest): boolean {
  const method = request.method.toUpperCase();
  return request.form_submit || (method !== "GET" && method !== "HEAD");
}

/** Why the site policy refuses `request`, or null when it may be sent. */
export function requestRefusal(request: BrowserRequest, allow: readonly string[]): string | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return `Browser: ${JSON.stringify(request.url)} is not a valid URL`;
  }
  if (url.protocol === "file:") return "Browser: a page may not read local files";
  if (!isWrite(request)) return null;
  const route = routeUrl(request.url, allow);
  if ("refused" in route) return route.refused;
  return route.writes ? null : `Browser: a write (${request.form_submit ? "form submit" : request.method.toUpperCase()}) to ${hostOf(url)} is refused: writes go only to localhost and the browser.allow hosts`;
}
