// The Browser port (design 05-browser): a web browser a build agent, the dashboard and the CLI read pages through
// (the Browser tool, src/worker/tools/browser.ts, and browser.read, src/api/capabilities/browser.ts). Selected by
// `browser.backend` in factory.config.json; optional: `none` or left out selects no backend and offers no Browser tool.
// Plain values only, so a fake needs no browser. Routing and site policy (src/browser/) decide, before a backend runs,
// whether a URL may be opened; the backend asks `allow` for every request the page makes and drops the refused ones.

/** One request a page makes: its URL, its HTTP method, whether it is a form submit, and the page that sends it. */
export interface BrowserRequest {
  url: string;
  method: string;
  form_submit: boolean;
  /** The sending page's URL (for a redirect, the URL that redirected); null: the agent's own navigation. */
  page: string | null;
}

/** The site policy's data: the `browser.allow` hosts and the factory dashboard's port (null: none). */
export interface SitePolicy {
  allow: readonly string[];
  dashboard_port: number | null;
}

/** What opening a page needs. */
export interface BrowserOpen {
  /** The policy's data, for the checks a backend makes inside the page (its WebSocket guard); `allow` decides. */
  policy: SitePolicy;
  /** An http or https URL the site policy allowed. */
  url: string;
  /** The run folder (absolute): the fresh profile lives under it, and screenshots may only be saved inside it. */
  run_dir: string;
  /**
   * The site policy for each request the page and every frame, worker or popup it starts makes, WebSockets included;
   * a refused request is dropped, never sent. The backend waits for the answer before the request goes out.
   */
  allow(request: BrowserRequest): Promise<boolean>;
}

/** An open page. close() removes its profile and is safe to call twice. */
export interface BrowserPage {
  /** Where the page ended up, after any redirect. */
  readonly url: string;
  /** The page's HTTP status; null when the backend could not tell. */
  readonly status: number | null;
  /** The page's visible text. */
  text(): Promise<string>;
  /** Saves a PNG of the page at `path` (absolute); rejects for a path outside the run folder. */
  screenshot(path: string): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserBackend {
  /** Opens `url` in a fresh profile under the run folder; rejects when the page does not load in time. */
  open(request: BrowserOpen): Promise<BrowserPage>;
  /** The addresses `host` resolves to, as the browser would reach it; empty when it does not resolve. */
  resolve(host: string): Promise<string[]>;
}

/**
 * One page read in the selected backend (src/browser/setup.ts `pageReader`, built by compose): routing and the site
 * policy first, a fresh profile under `run_dir`, the page closed after. WorkerDeps carries it; the Browser tool
 * (src/worker/tools/browser.ts) states the same shape, since worker/ does not import interfaces/ (dependency-direction).
 */
export type ReadPage = (ask: { url: string; run_dir: string; screenshot?: string | undefined }) =>
  Promise<{ url: string; status: number | null; text: string; screenshot: string | null } | { refused: string }>;
