import type { ToolSpec } from "../../shared/tools/types.js";
import { Refusal, capped, defineTool, str } from "./guard.js";

/**
 * One page read in the selected backend (src/browser/read-page.ts `readPage`, bound to the backend and browser.allow):
 * routing and the site policy first, a fresh profile under `run_dir`, the page closed after.
 */
export type ReadPage = (ask: { url: string; run_dir: string; screenshot?: string | undefined }) =>
  Promise<{ url: string; status: number | null; text: string; screenshot: string | null } | { refused: string }>;

/**
 * A build agent's browser (design 05-browser): opens any http or https page in the selected backend, a fresh profile
 * under the run folder each call, and returns its text; a screenshot is saved only inside the run folder. Routing and
 * the site policy (src/browser/routing.ts) refuse other URL schemes and any write outside localhost and browser.allow.
 * Not Browse: Browse GETs only the owner-set URL and starts no browser. Offered only while a backend is selected.
 */
export function browserTool(readPage: ReadPage): ToolSpec {
  return defineTool({
    name: "Browser",
    description: "Open a web page in a headless browser and return its text: a local app on localhost, or any http or https site to research. "
      + "Optionally save a PNG screenshot to a path inside the run folder. Pages may write (submit forms, POST) only to localhost and the owner's allowed hosts.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "The http or https URL to open" },
        screenshot: { type: "string", description: "A file path inside the run folder to save a PNG screenshot to; may be left out" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    capability: "write",
    async run(input, ctx) {
      const read = await readPage({ url: str(input, "url", true), run_dir: ctx.policy.workdir, screenshot: str(input, "screenshot", false) });
      if ("refused" in read) throw new Refusal(read.refused);
      const head = [`URL: ${read.url}`, `Status: ${read.status ?? "unknown"}`, ...(read.screenshot === null ? [] : [`Screenshot: ${read.screenshot}`])];
      return capped(ctx, `${head.join("\n")}\n\n${read.text}`);
    },
  });
}
