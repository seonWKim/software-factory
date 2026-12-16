// Browser routing and site policy (design 05-browser): pure functions, no I/O. Routing picks which browser opens a URL;
// the site policy says whether a request may be sent. The routing table, until phase 2 adds Chrome:
//
//   site                          browser    writes
//   localhost (and loopback)      headless   allowed
//   a host on browser.allow       headless   allowed
//   a private or metadata address refused
//   any other http or https site  headless   refused (until phase 3)
//   anything else (file:, ftp:)   refused
//
// A write is any request that is not GET or HEAD, or a form submit. The sending page matters too: a page that is not
// localhost or on browser.allow may send no request at all to localhost, a private address or an allow-list host, and
// no page reaches the factory's own dashboard port. WebSockets go only to localhost and browser.allow.

import type { BrowserRequest, SitePolicy } from "../interfaces/browser.js";

export type { SitePolicy };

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
export function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
}

/** localhost, a *.localhost name, 127.0.0.0/8 or ::1. */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(h) || h === "::1";
}

/** The four bytes of a dotted IPv4 address, or null. */
function ipv4(h: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  const bytes = m === null ? [] : m.slice(1).map(Number);
  return bytes.length === 4 && bytes.every((b) => b <= 255) ? bytes : null;
}

/**
 * An address no page may reach unless it is localhost or on browser.allow: 10/8, 172.16/12, 192.168/16, 169.254/16
 * (the cloud metadata address 169.254.169.254 in it), 0/8 and 127/8, and their IPv6 equivalents (fc00::/7, fe80::/10,
 * ::, ::1, and any IPv4-mapped or NAT64 form of the IPv4 ones). A name is not an address: false.
 */
export function isPrivateAddress(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  const v4 = ipv4(h);
  if (v4 !== null) {
    const [a, b] = v4 as [number, number];
    return a === 10 || a === 0 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (!h.includes(":")) return false;
  const embedded = /(?:^::ffff:|^64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(h)?.[1];
  if (embedded !== undefined) return isPrivateAddress(embedded);
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (hex) {
    const n = (parseInt(hex[1]!, 16) << 16) | parseInt(hex[2]!, 16);
    return isPrivateAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."));
  }
  if (h === "::" || h === "::1") return true;
  return /^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h);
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

/** The route for opening `raw`, or why it is refused (a private or metadata address off the allow list among them). */
export function routeUrl(raw: string, allow: readonly string[]): Route | { refused: string } {
  const url = webUrl(raw);
  if ("refused" in url) return url;
  const site = siteOf(hostOf(url), allow);
  if (site === "other" && isPrivateAddress(hostOf(url))) return { refused: privateRefusal(hostOf(url)) };
  return { browser: "headless", site, writes: site !== "other" };
}

function privateRefusal(host: string, address?: string): string {
  return `Browser: ${host}${address === undefined ? "" : ` (${address})`} is a private, link-local or metadata address; only localhost and the browser.allow hosts are reached there`;
}

/** A request that is not GET or HEAD, or a form submit. */
export function isWrite(request: Pick<BrowserRequest, "method" | "form_submit">): boolean {
  const method = request.method.toUpperCase();
  return request.form_submit || (method !== "GET" && method !== "HEAD");
}

/** Whether `page` (a URL) is on localhost or on browser.allow; anything that is not an http or https URL is not. */
function trustedPage(page: string, allow: readonly string[]): boolean {
  try {
    const url = new URL(page);
    return (url.protocol === "http:" || url.protocol === "https:") && siteOf(hostOf(url), allow) !== "other";
  } catch {
    return false;
  }
}

/**
 * Why the site policy refuses `request`, sent by `page` (the sending page's URL; null: the agent's own navigation),
 * or null when it may be sent. `addresses` are what the request's host resolves to; a private one refuses it as the
 * literal address would.
 */
export function requestRefusal(request: Pick<BrowserRequest, "url" | "method" | "form_submit">, page: string | null, policy: SitePolicy, addresses: readonly string[] = []): string | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return `Browser: ${JSON.stringify(request.url)} is not a valid URL`;
  }
  if (url.protocol === "file:") return "Browser: a page may not read local files";
  const socket = url.protocol === "ws:" || url.protocol === "wss:";
  if (!socket && url.protocol !== "http:" && url.protocol !== "https:") return null; // data:, blob:, about: reach no host
  const host = hostOf(url);
  const site = siteOf(host, policy.allow);
  const port = Number(url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80));
  if (site === "local" && policy.dashboard_port !== null && port === policy.dashboard_port) return "Browser: no page request reaches the factory's dashboard port";
  if (site === "other") {
    if (isPrivateAddress(host)) return privateRefusal(host);
    const inner = addresses.find(isPrivateAddress);
    if (inner !== undefined) return privateRefusal(host, inner);
  }
  if (page !== null && !trustedPage(page, policy.allow) && site !== "other") {
    return `Browser: a page outside localhost and the browser.allow hosts may send no request to ${host}`;
  }
  if (socket) return site === "other" ? `Browser: a WebSocket to ${host} is refused: WebSockets go only to localhost and the browser.allow hosts` : null;
  if (!isWrite(request) || site !== "other") return null;
  return `Browser: a write (${request.form_submit ? "form submit" : request.method.toUpperCase()}) to ${host} is refused: writes go only to localhost and the browser.allow hosts`;
}
