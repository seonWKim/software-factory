import { isAbsolute, relative, resolve } from "node:path";
import type { ToolContext, ToolSpec } from "../../shared/tools/types.js";
import { Refusal, canonicalize, capped, checkPath, defineTool, str } from "./guard.js";

/**
 * The screenshot file as a symlink-free path relative to the run folder. The tool writes it in the worker, outside
 * the agent's sandbox, so it takes the Write tool's check (checkPath: symlinks resolved, deny_paths, no read-only
 * roots) and must then sit in the run folder itself, not in a writable_paths entry. Refused otherwise.
 */
async function screenshotPath(ctx: ToolContext, name: string): Promise<string> {
  const { path } = await checkPath({ ...ctx, policy: { ...ctx.policy, readable_paths: [] } }, name);
  const [dir] = await canonicalize(ctx, [resolve(ctx.policy.workdir)]);
  const rel = dir === null || dir === undefined ? "" : relative(dir, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Refusal("Browser: a screenshot is saved only inside the run folder");
  return rel;
}

/** The Browser tool's name, as a role's `tools` list names it (src/worker/roles/implement.role.ts). */
export const BROWSER_TOOL = "Browser";

/**
 * One page read in the selected backend (src/browser/setup.ts `pageReader`, built by compose): routing and the site
 * policy first, a fresh profile under `run_dir`, the page closed after.
 */
export type ReadPage = (ask: { url: string; run_dir: string; screenshot?: string | undefined }) =>
  Promise<{ url: string; status: number | null; text: string; screenshot: string | null } | { refused: string }>;

/**
 * A build agent's browser (design 05-browser): opens any http or https page in the selected backend, a fresh profile
 * under the run folder each call, and returns its text; a screenshot is saved only inside the run folder. Routing and
 * the site policy (src/browser/routing.ts) refuse other URL schemes, and drop any write the page makes outside
 * localhost and browser.allow, so the tool is `read`: the agent itself never submits or posts anything through it.
 * Not Browse: Browse GETs only the owner-set URL and starts no browser. Offered only while a backend is selected
 * (toolsNamed, src/worker/support.ts).
 */
export function browserTool(readPage: ReadPage): ToolSpec {
  return defineTool({
    name: BROWSER_TOOL,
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
    capability: "read",
    async run(input, ctx) {
      const url = str(input, "url", true);
      const shot = str(input, "screenshot", false);
      const screenshot = shot === undefined ? undefined : await screenshotPath(ctx, shot);
      const read = await readPage({ url, run_dir: ctx.policy.workdir, screenshot });
      if ("refused" in read) throw new Refusal(read.refused);
      const head = [`URL: ${read.url}`, `Status: ${read.status ?? "unknown"}`, ...(read.screenshot === null ? [] : [`Screenshot: ${read.screenshot}`])];
      return capped(ctx, `${head.join("\n")}\n\n${read.text}`);
    },
  });
}
