// The DevTools driver's target guard (design 05-browser): every target Chrome starts for the page (out-of-process
// iframes, dedicated, shared and service workers) is auto-attached paused (waitForDebuggerOnStart), given the same
// request interception (Fetch) and WebSocket guard as the page, and only then let run. A second page (a popup) or a
// target of any other type is closed and never let run. Requests are paused and sent only when the site policy allows
// them for every page that sends them: the frame's own URL, the top page's, the targets above it, and for a redirect
// the URL that redirected. Pure over `send`: a test drives it with a fake connection.

import type { BrowserRequest, SitePolicy } from "../../interfaces/browser.js";

/** One DevTools command, on a target's session (flat mode) or, without one, on the browser. */
export type Send = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;

/** The target types that are attached and guarded; a second `page` is a popup and is closed. */
export const GUARDED_TYPES: readonly string[] = ["page", "iframe", "worker", "shared_worker", "service_worker"];

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

/**
 * Which navigations are form submits: `requested` records a frame's requested navigation (Page.frameRequestedNavigation),
 * and `take` says, once, whether the document request for `url` came from a form submit. URLs compare without fragment.
 */
export class FormSubmits {
  private readonly pending = new Set<string>();
  private static key(url: string): string {
    return url.replace(/#.*$/, "");
  }
  requested(reason: string, url: string): void {
    if (reason === "formSubmissionGet" || reason === "formSubmissionPost") this.pending.add(FormSubmits.key(url));
  }
  take(url: string): boolean {
    return this.pending.delete(FormSubmits.key(url));
  }
}

/**
 * The in-page WebSocket guard, run in every frame before its scripts and in every worker before it runs: a WebSocket
 * opens only from a page on localhost or browser.allow, to localhost or browser.allow, never to the dashboard port.
 * WebSocketStream is removed. The driver also refuses any WebSocket Chrome reports (Network.webSocketCreated) that
 * the site policy refuses, closing its target; this guard stops it before the handshake.
 */
export function socketGuard(policy: SitePolicy): string {
  const p = JSON.stringify({ allow: policy.allow.map((a) => a.trim().toLowerCase().replace(/\.$/, "")).filter((a) => a !== ""), port: policy.dashboard_port });
  return `(() => { const P = ${p}; const W = globalThis.WebSocket; if (typeof W !== "function") return;
  const host = (u) => u.hostname.toLowerCase().replace(/\\.$/, "");
  const local = (h) => h === "localhost" || h.endsWith(".localhost") || /^127(\\.\\d{1,3}){3}$/.test(h) || h === "[::1]";
  const trusted = (h) => local(h) || P.allow.some((a) => h === a || h.endsWith("." + a));
  const ok = (raw) => { const u = new URL(String(raw), globalThis.location.href); const h = host(u);
    const port = Number(u.port || (u.protocol === "wss:" || u.protocol === "https:" ? 443 : 80));
    return trusted(host(new URL(globalThis.location.href))) && trusted(h) && !(local(h) && port === P.port); };
  function WebSocket(url, protocols) { if (!ok(url)) throw new DOMException("Browser: this WebSocket is refused", "SecurityError");
    return protocols === undefined ? new W(url) : new W(url, protocols); }
  const fixed = (value) => ({ value, writable: false, configurable: false });
  Object.defineProperty(WebSocket, "prototype", fixed(W.prototype)); Object.assign(WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  Object.defineProperty(W.prototype, "constructor", fixed(WebSocket)); // the native constructor is never handed out
  Object.defineProperty(globalThis, "WebSocket", { value: WebSocket, writable: false, configurable: false });
  Object.defineProperty(globalThis, "WebSocketStream", { value: undefined, writable: false, configurable: false }); })()`;
}

interface Session {
  targetId: string;
  type: string;
  /** The target's URL: its main frame's for a page or iframe, the script's for a worker. */
  url: string;
  /** The session the target was attached from; undefined: the browser. */
  parent: string | undefined;
  frames: Map<string, string>;
  /** Each paused request's URL, by Fetch request id, so a redirect knows the URL that redirected. */
  requests: Map<string, string>;
}

/** A URL a page has: http or https (a blob: URL by its origin's URL); anything else (about:, data:) has none. */
function webPage(url: string | undefined): string | null {
  const u = url?.startsWith("blob:") ? url.slice(5) : url;
  return u !== undefined && /^https?:/i.test(u) ? u : null;
}

export class TargetGuard {
  private readonly sessions = new Map<string, Session>();
  private readonly forms = new FormSubmits();
  private mainTarget: string | null = null;
  /** The first page's session, once it is attached. */
  main: string | null = null;
  /** The type of every target closed before it could run, in order. */
  readonly blocked: string[] = [];
  /** Why the page was closed (a refused WebSocket); null while it is not. */
  refusal: string | null = null;
  private ready!: { resolve(session: string): void; reject(e: Error): void };
  private readonly mainReady = new Promise<string>((resolve, reject) => (this.ready = { resolve, reject }));

  constructor(private readonly send: Send, private readonly allow: (r: BrowserRequest) => Promise<boolean>, private readonly policy: SitePolicy) {
    this.mainReady.catch(() => undefined);
  }

  /** Auto-attaches every new target, then guards the first page, `targetId`; resolves with its session once it may run. */
  async start(targetId: string): Promise<string> {
    this.mainTarget = targetId;
    await this.send("Target.setAutoAttach", AUTO_ATTACH);
    if (this.main === null) await this.send("Target.attachToTarget", { targetId, flatten: true });
    return this.mainReady;
  }

  /** One DevTools event, from the browser (no session) or a target's session. */
  on(method: string, params: Record<string, unknown>, sessionId?: string): void {
    if (method === "Target.attachedToTarget") {
      void this.attached(params, sessionId);
      return;
    }
    const s = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    if (s === undefined || sessionId === undefined) return;
    if (method === "Fetch.requestPaused") void this.paused(sessionId, s, params);
    else if (method === "Network.webSocketCreated") void this.socket(sessionId, s, String(params.url));
    else if (method === "Page.frameRequestedNavigation") this.forms.requested(String(params.reason), String(params.url));
    else if (method === "Page.frameNavigated") {
      const frame = params.frame as { id: string; url: string; parentId?: string };
      s.frames.set(frame.id, frame.url);
      if (frame.parentId === undefined) s.url = frame.url;
    }
  }

  private async attached(params: Record<string, unknown>, parent: string | undefined): Promise<void> {
    const sessionId = String(params.sessionId);
    const t = params.targetInfo as { targetId: string; type: string; url: string };
    if (this.sessions.has(sessionId)) return;
    const isMain = t.type === "page" && t.targetId === this.mainTarget && this.main === null;
    if (!GUARDED_TYPES.includes(t.type) || (t.type === "page" && !isMain)) return this.block(t);
    this.sessions.set(sessionId, { targetId: t.targetId, type: t.type, url: t.url, parent, frames: new Map(), requests: new Map() });
    if (isMain) this.main = sessionId;
    const on = (m: string, p: Record<string, unknown> = {}) => this.send(m, p, sessionId);
    const guard = socketGuard(this.policy);
    try {
      const framed = t.type === "page" || t.type === "iframe";
      await Promise.all([
        on("Network.enable"),
        on("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }),
        ...(framed ? [on("Page.enable"), on("Page.addScriptToEvaluateOnNewDocument", { source: guard, runImmediately: true })] : []),
      ]);
      if (!framed) await on("Runtime.evaluate", { expression: guard }).catch(() => undefined); // backstop: webSocketCreated
      await on("Target.setAutoAttach", AUTO_ATTACH).catch(() => undefined); // a worker may start no targets of its own
      if (params.waitingForDebugger === true) await on("Runtime.runIfWaitingForDebugger");
      if (isMain) this.ready.resolve(sessionId);
    } catch (err) {
      this.sessions.delete(sessionId);
      await this.block(t);
      if (isMain) this.ready.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Closes a target that may not run; attached paused, it never ran. */
  private async block(t: { targetId: string; type: string }): Promise<void> {
    this.blocked.push(t.type);
    await this.send("Target.closeTarget", { targetId: t.targetId }).catch(() => undefined);
  }

  /** Every page that sends a request from `s`: the redirecting URL, the top page, the frame and each target above it. */
  private senders(s: Session, frameId?: unknown, redirectedFrom?: string): (string | null)[] {
    const pages: (string | null)[] = [webPage(redirectedFrom), webPage(this.main === null ? undefined : this.sessions.get(this.main)?.url)];
    if (typeof frameId === "string") pages.push(webPage(s.frames.get(frameId)));
    for (let at: Session | undefined = s; at !== undefined; at = at.parent === undefined ? undefined : this.sessions.get(at.parent)) pages.push(webPage(at.url));
    const known = [...new Set(pages.filter((p): p is string => p !== null))];
    return known.length === 0 ? [null] : known;
  }

  private async allowed(r: Omit<BrowserRequest, "page">, pages: (string | null)[]): Promise<boolean> {
    return (await Promise.all(pages.map((page) => this.allow({ ...r, page })))).every(Boolean);
  }

  private async paused(sessionId: string, s: Session, p: Record<string, unknown>): Promise<void> {
    const r = p.request as { url: string; method: string };
    const requestId = String(p.requestId);
    const from = p.redirectedRequestId === undefined ? undefined : s.requests.get(String(p.redirectedRequestId));
    s.requests.set(requestId, r.url);
    const form_submit = p.resourceType === "Document" && this.forms.take(r.url);
    const ok = await this.allowed({ url: r.url, method: r.method, form_submit }, this.senders(s, p.frameId, from)).catch(() => false);
    const answer = ok ? { requestId } : { requestId, errorReason: "BlockedByClient" };
    await this.send(ok ? "Fetch.continueRequest" : "Fetch.failRequest", answer, sessionId).catch(() => undefined);
  }

  /** A WebSocket Chrome opened that the policy refuses: its target is closed, and a closed page fails the read. */
  private async socket(sessionId: string, s: Session, url: string): Promise<void> {
    if (await this.allowed({ url, method: "GET", form_submit: false }, this.senders(s)).catch(() => false)) return;
    if (sessionId === this.main) this.refusal = `Browser: the page opened a WebSocket to ${url}, which is refused; the page was closed`;
    await this.block(s);
  }
}
