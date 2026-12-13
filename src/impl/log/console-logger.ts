import { mkdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { sendLogLinesTo } from "../../shared/log.js";
import { appendRotating } from "./log-rotation.js";

// ConsoleLogger lives in the kernel (src/shared/log.ts) so adapters may use it; re-exported here for its callers.
export { ConsoleLogger } from "../../shared/log.js";

/** The state folder's log folder (design 04-chat-agent): one `<source>.log` per source, appended by every ConsoleLogger once logToFiles names it. */
export const LOGS_DIR = "logs";
/** The log files logs.tail reads: the controller's, the worker's, and every other component's (the loops beside them). */
export const LOG_SOURCES = ["controller", "worker", "loop"] as const;
export type LogSource = (typeof LOG_SOURCES)[number];

/** The source a component's lines go to: controller and worker by name, every other component (outbound, schedule, forge…) to loop. */
export const logSourceOf = (component: string): LogSource => (component === "controller" || component === "worker" ? component : "loop");

/** From now on every ConsoleLogger of this process also appends its lines to `<dir>/<source>.log`; null stops it. */
export function logToFiles(dir: string | null): void {
  if (dir === null) return sendLogLinesTo(null);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  sendLogLinesTo((line, component, nowMs) => appendRotating(join(dir, `${logSourceOf(component)}.log`), line, nowMs));
}

/** The last `maxBytes` of one file as text from a whole line; `whole` when nothing older was left out; null when it does not exist. */
async function readFileTail(path: string, maxBytes: number): Promise<{ text: string; whole: boolean } | null> {
  const fh = await open(path, "r").catch(() => null);
  if (fh === null) return null;
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes), buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start === 0 ? { text, whole: true } : { text: text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : "", whole: false };
  } finally {
    await fh.close();
  }
}

/**
 * The last `maxBytes` of `<dir>/<source>.log` as text, starting at a whole line, and whether older text was left out;
 * null when no file exists. When the current file is shorter than `maxBytes`, the end of `<source>.log.1` (design 08-log-files) fills the rest, so the last lines still show right after a rotation.
 * A line longer than that is left out, never answered from its middle. Reads only the tail, so a long log costs no more than a short one.
 */
export async function readLogTail(dir: string, source: LogSource, maxBytes: number): Promise<{ text: string; cut: boolean } | null> {
  const path = join(dir, `${source}.log`);
  const cur = await readFileTail(path, maxBytes);
  if (cur !== null && !cur.whole) return { text: cur.text, cut: true };
  const curBytes = cur === null ? 0 : Buffer.byteLength(cur.text);
  const old = curBytes < maxBytes ? await readFileTail(`${path}.1`, maxBytes - curBytes) : null;
  if (cur === null && old === null) return null;
  return { text: (old?.text ?? "") + (cur?.text ?? ""), cut: old !== null && !old.whole };
}
