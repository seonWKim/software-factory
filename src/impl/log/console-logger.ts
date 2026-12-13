import { mkdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { LogFields, Logger } from "../../shared/log.js";
import type { Clock } from "../../interfaces/clock.js";
import { appendRotating } from "./log-rotation.js";

/** The state folder's log folder (design 04-chat-agent): one `<source>.log` per source, appended by every ConsoleLogger once logToFiles names it. */
export const LOGS_DIR = "logs";
/** The log files logs.tail reads: the controller's, the worker's, and every other component's (the loops beside them). */
export const LOG_SOURCES = ["controller", "worker", "loop"] as const;
export type LogSource = (typeof LOG_SOURCES)[number];

/** The source a component's lines go to: controller and worker by name, every other component (outbound, schedule, forge…) to loop. */
export const logSourceOf = (component: string): LogSource => (component === "controller" || component === "worker" ? component : "loop");

/** The folder this process appends its log lines to (compose.ts build sets it); null: stderr only. */
let filesDir: string | null = null;

/** From now on every ConsoleLogger of this process also appends its lines to `<dir>/<source>.log`; null stops it. */
export function logToFiles(dir: string | null): void {
  if (dir !== null) mkdirSync(dir, { recursive: true, mode: 0o700 });
  filesDir = dir;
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

/** One JSON line per event on stderr, and in the source's log file once logToFiles names a folder. */
export class ConsoleLogger implements Logger {
  constructor(
    private readonly clock: Clock,
    private readonly component: string,
  ) {}

  info(msg: string, fields?: LogFields): void {
    this.write("info", msg, fields);
  }
  warn(msg: string, fields?: LogFields): void {
    this.write("warn", msg, fields);
  }
  error(msg: string, fields?: LogFields): void {
    this.write("error", msg, fields);
  }

  private write(level: string, msg: string, fields?: LogFields): void {
    const line = `${JSON.stringify({ at: this.clock.now().toISOString(), level, component: this.component, msg, ...fields })}\n`;
    process.stderr.write(line);
    if (filesDir === null) return;
    try {
      appendRotating(join(filesDir, `${logSourceOf(this.component)}.log`), line, this.clock.now().getTime());
    } catch {
      // A full disk or a removed folder never stops the process: stderr still has the line.
    }
  }
}
