// One tool call of a chat turn (design 04-chat-agent): the phase it runs in, its run (a write here, a read through the
// broker), what the model reads of a write held for the owner, and page_capture, the read whose result holds a picture.

import type { ChatTurnPhase } from "../interfaces/factory-store.js";
import type { LLMToolCall } from "../shared/llm-provider.js";
import type { ToolBroker, ToolCallContext } from "../shared/tool-broker.js";
import { isRecord } from "../shared/is-record.js";
import { SCREENSHOT_SIZES, SCREENSHOT_THEMES } from "../shared/screenshots.js";
import type { ChatTool, ChatWriteTool, FeatureCaller } from "./chat-agent-tools.js";

/** A caller's status as the tool's error code. */
export const callError = (status: number): string => (status === 404 ? "not_found" : status === 405 ? "not_get" : status === 400 ? "bad_input" : "refused");

/** The capability page_capture calls, and the chat tool's name. */
export const PAGES_CAPTURE = "pages.capture";
export const PAGE_CAPTURE = "page_capture";

/** The picture a page_capture result carries: the step loop sends it to the model as image input and keeps only its name. */
export interface ToolPicture { name: string; media_type: "image/png"; data: string }

/**
 * page_capture: one fresh PNG of a dashboard page on this computer (pages.capture through the chat's GET caller), as
 * text naming it plus the picture, which the step loop scans and sends to the model beside the owner's images.
 */
export function pageCaptureTool(callFeature: FeatureCaller): ChatTool {
  const widths = SCREENSHOT_SIZES.map((s) => s.width);
  return {
    name: PAGE_CAPTURE,
    read_only: true,
    description: "Takes one fresh picture of a page of the owner's dashboard on this computer, to compare it with a mockup or picture the owner sent: "
      + "the picture comes after the tool results as an image. page is a dashboard page path such as tasks, tasks?tab=work, health or settings, never a URL; "
      + `width ${widths.join(" or ")}; theme ${SCREENSHOT_THEMES.join(" or ")}. Answer the differences as a list, one per line.`,
    input_schema: {
      type: "object",
      properties: {
        page: { type: "string", description: "The page path under /app/, such as tasks or tasks?tab=work." },
        width: { type: "integer", enum: widths, description: "The window width in CSS pixels." },
        theme: { type: "string", enum: [...SCREENSHOT_THEMES], description: "The colour theme." },
      },
      required: ["page", "width", "theme"],
      additionalProperties: false,
    },
    async call(args) {
      const page = isRecord(args) && typeof args.page === "string" ? args.page : null;
      if (page === null) return { ok: false, error_code: "bad_args", message: "page must be a dashboard page path" };
      const { width, theme } = args as { width?: unknown; theme?: unknown };
      const r = await callFeature(PAGES_CAPTURE, { page, width, theme });
      if (r.status !== 200) {
        const error = isRecord(r.value) && typeof r.value.error === "string" ? r.value.error : `${PAGES_CAPTURE} answered ${r.status}`;
        return { ok: false, error_code: callError(r.status), message: error };
      }
      const v = r.value as { png: string; width: number; theme: string };
      const picture: ToolPicture = { name: `page-${page.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "floor"}-${v.width}-${v.theme}.png`, media_type: "image/png", data: v.png };
      return { ok: true, content: { page, width: v.width, theme: v.theme, picture } };
    },
  };
}

/** The name of the tool that names the items a reply gets cards for (design 04-chat-agent). */
export const SHOW_CARDS = "show_cards";

/** show_cards for one chat turn: its descriptor, its call (writes nothing), and the ids the calls named (`earlier`: those of a resumed turn's calls), each once, in call order. */
export function showCardsTool(earlier: readonly string[] = []): ChatWriteTool & { shown(): string[] } {
  const shown: string[] = [...earlier];
  return {
    descriptor: {
      name: SHOW_CARDS, read_only: true,
      description: "Names the items the owner's question is about, so the page shows their cards under your reply. Call it once, with the short or full ids of those items, for a question about an item or items, and for every item that needs the owner when asked what needs them. Call it with no ids or not at all for a question about the factory as a whole (main, the load, the queue). Only an item you read in this turn gets a card.",
      input_schema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, description: "The ids of the items the question is about." } }, required: ["ids"], additionalProperties: false },
    },
    call: async (args) => {
      const ids = (args as { ids?: unknown } | null)?.ids;
      if (!Array.isArray(ids) || !ids.every((i) => typeof i === "string")) return { ok: false, error_code: "bad_args", message: "ids must be a list of item ids" };
      for (const id of ids as string[]) if (!shown.includes(id)) shown.push(id);
      return { ok: true, content: { shown: ids.length } };
    },
    shown: () => shown,
  };
}

/** A write the turn held for the owner's Confirm (design 04-chat-agent): its held write's id, the chat tool that held it and a summary of what it holds, in the owner's words when the tool gave one, with the body under it (what a build changes, a task's text). Page data: the model sees none of the three. */
export interface HeldInTurn { id: string; tool: string; summary?: string; body?: string }

/**
 * The phase a tool call runs in: the phase of its entry in CHAT_WRITE_TOOLS for an offered write tool, reading for an
 * offered read-only tool, null for a name the turn does not offer (refused without running, so the phase stays as it
 * was). Never the tool's name.
 */
export const toolPhase = (call: LLMToolCall, allowed: ReadonlySet<string>, writes: readonly { tool: ChatWriteTool; phase: ChatTurnPhase }[]): ChatTurnPhase | null =>
  writes.find((w) => w.tool.descriptor.name === call.name)?.phase ?? (allowed.has(call.name) ? "reading" : null);

/** What the model reads for a held write in place of its id and the gate's `confirm <id>` reply: the page shows the card, whose buttons differ by tool. */
export const HELD_FOR_CONFIRM = "Held: the page asks the owner under the reply, with its own buttons. Nothing is written, drafted or started yet.";

/**
 * A write's held content as the model reads it: no held write id and no `confirm <id>` line (they are page data, which
 * `held` collects with the tool's name), the message HELD_FOR_CONFIRM. Any other content as it is.
 */
function heldForModel(content: unknown, tool: string, held: HeldInTurn[]): unknown {
  if (typeof content !== "object" || content === null || (content as { outcome?: unknown }).outcome !== "held") return content;
  const { held_write, summary, body, message: _message, ...rest } = content as { held_write?: unknown; summary?: unknown; body?: unknown; message?: unknown };
  const words = (v: unknown): v is string => typeof v === "string" && v !== "";
  if (typeof held_write === "string") held.push({ id: held_write, tool, ...(words(summary) && { summary }), ...(words(body) && { body }) });
  return { ...rest, message: HELD_FOR_CONFIRM };
}

/**
 * A page_capture result split into its picture and the result's text without the bytes, where `picture` names it as
 * sent after the tool results or as withheld by the scan; any other result has no picture and keeps its text.
 */
export function takePicture(call: LLMToolCall, raw: string): { picture?: ToolPicture; text: (sent: boolean) => string } {
  const same = { text: () => raw };
  if (call.name !== PAGE_CAPTURE) return same;
  const v = JSON.parse(raw) as { picture?: Partial<ToolPicture> } | null;
  const p = v?.picture;
  if (typeof p?.name !== "string" || typeof p.data !== "string") return same;
  const picture: ToolPicture = { name: p.name, media_type: "image/png", data: p.data };
  return {
    picture,
    text: (sent) => JSON.stringify({ ...v, picture: sent ? `${p.name}: sent after these tool results as an image` : `${p.name}: withheld, the leak scan flagged it; it is not sent` }),
  };
}

/**
 * One tool call's result as the `tool` message's text: the tool's content, or `{ error }`. The writes run here, the
 * rest through the broker; a held write's id goes to `held`, not to the model.
 */
export async function runTool(broker: ToolBroker, allowed: ReadonlySet<string>, ctx: ToolCallContext, call: LLMToolCall, writes: readonly ChatWriteTool[], held: HeldInTurn[]): Promise<string> {
  const write = writes.find((w) => w.descriptor.name === call.name) ?? null;
  if (write === null && !allowed.has(call.name)) return JSON.stringify({ error: `${call.name} is not a read-only tool the chat may call.` });
  let args: unknown;
  try {
    args = call.arguments.trim() === "" ? {} : JSON.parse(call.arguments);
  } catch {
    return JSON.stringify({ error: "The arguments are not JSON." });
  }
  try {
    const r = write ? await write.call(args) : await broker.call(ctx, call.name, args);
    if (!r.ok) return JSON.stringify({ error: r.message });
    return JSON.stringify(write ? heldForModel(r.content ?? null, call.name, held) : r.content ?? null);
  } catch {
    return JSON.stringify({ error: `${call.name} failed.` });
  }
}
