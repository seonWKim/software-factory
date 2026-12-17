// The page picture capability (design 04-chat-agent, RFC 0028 P11): pages.capture answers one fresh PNG of one page of
// the owner's running dashboard on this computer, so the chat's page_capture can set it beside the owner's mockup. It
// runs the checkout's own scripts/responsive/capture.mjs, the merge screenshot run's capture (design 04-screenshots),
// through chromeBrowser on a host exec in the factory checkout, never an agent sandbox, with its env cut to CAPTURE_ENV.
// Only the pages the merge run captures with no dialog (the sidebar and its tabs, never the fixture's item pages), at the
// merge run's widths and themes; the capture only reads: it presses nothing and opens no other address. Nothing is cached.

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCREENSHOT_SIZES, SCREENSHOT_THEMES, type RunExec } from "../../shared/screenshots.js";
import { type Declared, declare, refuse } from "../registry.js";
import { bytes, integer, object, oneOf, string } from "../schema.js";

/**
 * The factory checkout this server runs from: the capture script, the sidebar list and the config are read there.
 * Resolved at the call, not at load: under a browser-like test environment this module's URL is not a file URL.
 */
const checkout = (): string => fileURLToPath(new URL("../../../", import.meta.url));

/** The longest one capture may take, Chrome's start included. */
const CAPTURE_TIMEOUT_MS = 120_000;

/** A command on this host in `cwd`, with only the env it is given (chromeBrowser passes captureEnv's). */
function hostExec(cwd: string): RunExec {
  return (cmd, o) => new Promise((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd, env: { ...o.env }, signal: o.signal, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString("utf8")));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
    child.on("error", (e) => resolve({ exit_code: null, stdout, stderr: stderr || e.message }));
    child.on("close", (code) => resolve({ exit_code: code, stdout, stderr }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(o.stdin ?? "");
  });
}

/** True when `page` holds an address rather than a page path: a scheme (`://`, localhost included) or a leading `//`. */
const isAddress = (page: string): boolean => page.includes("://") || page.trimStart().startsWith("//");

/** The owner's dashboard on this computer: 127.0.0.1 at the checkout config's ui.port (absent: the default). */
async function dashboardUrl(): Promise<string> {
  const [{ uiPort }, { CONFIG_FILE }] = await Promise.all([import("../../config-values.js"), import("../../load-config.js")]);
  let ui: unknown;
  try {
    ui = (JSON.parse(await readFile(join(checkout(), CONFIG_FILE), "utf8")) as { ui?: unknown }).ui;
  } catch {
    ui = undefined;
  }
  return `http://127.0.0.1:${uiPort(ui as Parameters<typeof uiPort>[0])}`;
}

const WIDTHS: readonly number[] = SCREENSHOT_SIZES.map((s) => s.width);

export const PAGES: readonly Declared[] = [
  declare({
    id: "pages.capture", area: "pages",
    description: "One fresh PNG of one page of the owner's running dashboard on this computer, as the merge screenshot run takes it (the whole page, nothing pressed): "
      + "page is a sidebar page path or one of its tabs (tasks, tasks?tab=work, health, settings), width 390 or 1280, theme light or dark. "
      + "400 for a URL or any page off that list, or another width or theme; 503 when the browser or the capture script is not available. Nothing is cached.",
    permission: "read", method: "GET", path: "/api/v1/pages/capture",
    input: object({ page: string(), width: integer(), theme: oneOf(SCREENSHOT_THEMES) }),
    output: object({ png: bytes(), width: integer(), theme: oneOf(SCREENSHOT_THEMES) }),
    run: async (_c, i) => {
      if (isAddress(i.page)) return refuse(400, "page is a dashboard page path, such as tasks, never a URL: only the dashboard on this computer is captured.");
      const size = SCREENSHOT_SIZES.find((s) => s.width === i.width);
      if (!size) return refuse(400, `width must be ${WIDTHS.join(" or ")}: the merge run's widths.`);
      const [{ CaptureUnavailable, capturePages }, { chromeBrowser }] = await Promise.all([import("../../shared/screenshots.js"), import("../../shared/chrome-browser.js")]);
      let pagesTs: string;
      try {
        pagesTs = await readFile(join(checkout(), "web/src/pages.ts"), "utf8");
      } catch {
        return refuse(503, "The checkout has no web/src/pages.ts: no page can be captured.");
      }
      const listed = capturePages(pagesTs).filter((p) => p.open === undefined && p.name !== "item" && p.name !== "transcript");
      if (!listed.some((p) => p.path === i.page)) return refuse(400, `page must be one of ${listed.map((p) => p.path || "(the floor: an empty path)").join(", ")}.`);
      const only = { path: i.page, width: size.width, theme: i.theme };
      const browser = chromeBrowser(process.env, { dashboard: await dashboardUrl(), only });
      const signal = AbortSignal.timeout(CAPTURE_TIMEOUT_MS);
      try {
        const session = await browser.open(hostExec(checkout()), signal);
        try {
          const page = session.pages.find((p) => p.path === i.page && p.open === undefined);
          if (!page) return refuse(503, `The capture script lists no page ${i.page}.`);
          const png = await session.shoot(page, { ...size, theme: i.theme });
          return { png: Buffer.from(png).toString("base64"), width: size.width, theme: i.theme };
        } finally {
          await session.close().catch(() => undefined);
        }
      } catch (e) {
        const reason = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);
        return refuse(e instanceof CaptureUnavailable ? 503 : 502, `The page was not captured: ${reason}`);
      }
    },
  }),
];
