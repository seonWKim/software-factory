// The macOS Computer (src/interfaces/computer.ts) with no npm dependency: screenshots by `screencapture`, input by
// CGEvents posted from one constant JXA script (jxa.ts), apps through NSWorkspace and the window list. Every process
// call goes through one injectable `exec` (file + argument array, never a shell string), so tests fake it and nothing a
// caller passes is ever parsed by a shell or becomes script source: typed text and app names travel in environment
// variables.
//
// Coordinates. The port's ScreenPoint is "in the screenshot's pixels", so the screenshot is taken in the space the
// input events use: logical points of the main display (CG global space, origin top-left). On a Retina display
// `screencapture` writes 2x pixels; screenshot() resamples the PNG down to the display's point size with `sips`, so
// width and height are points, a point the model reads off the image is the point click() posts, and the image is a
// quarter of the bytes. Only the main display is used; a point off it is refused before anything moves.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Computer, ComputerApp, MouseButton, ScreenPoint, Screenshot } from "../../../interfaces/computer.js";
import { APP_ENV, JXA, TEXT_ENV } from "./jxa.js";
import { parseCombo } from "./keys.js";

/** Runs `file` with `args` (no shell) and resolves its stdout; rejects on a non-zero exit. `env` adds to the process's. */
export type Exec = (file: string, args: readonly string[], opts?: { env?: Readonly<Record<string, string>> }) => Promise<{ stdout: string }>;

/** The real Exec: node's execFile, with a timeout so a stuck osascript never holds a run. */
export const execFileExec: Exec = (file, args, opts) =>
  new Promise((resolve, reject) => {
    const env = opts?.env ? { ...process.env, ...opts.env } : process.env;
    execFile(file, [...args], { env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      // Never the args in the message: the JXA source is long, and stderr is enough to say what went wrong.
      if (err) reject(new Error(`${file} failed: ${String(stderr).trim() || err.message}`));
      else resolve({ stdout: String(stdout) });
    });
  });

/** Width and height from a PNG's IHDR chunk (bytes 16-23, big-endian). Throws on anything that is not a PNG. */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 24 || sig.some((b, i) => png[i] !== b)) throw new Error("screencapture wrote no PNG");
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export interface MacosDeps {
  exec?: Exec;
  tmpDir?: () => string;
}

export class MacosComputer implements Computer {
  private readonly exec: Exec;
  private readonly tmp: () => string;

  constructor(deps: MacosDeps = {}) {
    this.exec = deps.exec ?? execFileExec;
    this.tmp = deps.tmpDir ?? tmpdir;
  }

  /** Runs one JXA action with numeric or fixed-word args; `env` carries caller text. Parses its JSON output. */
  private async jxa<T>(action: string, args: readonly (string | number)[] = [], env?: Record<string, string>): Promise<T> {
    const argv = ["-l", "JavaScript", "-e", JXA, action, ...args.map(String)];
    const { stdout } = await this.exec("osascript", argv, env ? { env } : undefined);
    return JSON.parse(stdout.trim() || "null") as T;
  }

  /** The main display's size in points, rounded to whole points. */
  private async display(): Promise<{ width: number; height: number }> {
    const d = await this.jxa<{ width: number; height: number }>("display");
    return { width: Math.round(d.width), height: Math.round(d.height) };
  }

  /** Rejects a point that is not two finite numbers on the main display, before any event is posted. */
  private async onScreen(what: string, p: ScreenPoint): Promise<void> {
    if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y)) throw new Error(`${what}: (${p?.x}, ${p?.y}) is not two finite numbers`);
    const { width, height } = await this.display();
    if (p.x < 0 || p.y < 0 || p.x >= width || p.y >= height) throw new Error(`${what}: (${p.x}, ${p.y}) is off the screen (${width}x${height})`);
  }

  async screenshot(): Promise<Screenshot> {
    const dir = await mkdtemp(join(this.tmp(), "sf-computer-"));
    try {
      const file = join(dir, "screen.png");
      // -x: no sound; -m: the main display only, the one whose points the input actions use.
      await this.exec("screencapture", ["-x", "-m", "-t", "png", file]);
      let png = new Uint8Array(await readFile(file));
      const captured = pngSize(png);
      const points = await this.display();
      if (points.width > 0 && points.height > 0 && (captured.width !== points.width || captured.height !== points.height)) {
        // Down to points, so the image's pixels are the coordinates click() takes (-z is height then width).
        await this.exec("sips", ["-z", String(points.height), String(points.width), file]);
        png = new Uint8Array(await readFile(file));
      }
      const { width, height } = pngSize(png);
      return { image: Buffer.from(png).toString("base64"), width, height };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async click(at: ScreenPoint, button: MouseButton = "left"): Promise<void> {
    if (button !== "left" && button !== "right") throw new Error(`click: button ${JSON.stringify(button)} is not left or right`);
    await this.onScreen("click", at);
    await this.jxa("click", [at.x, at.y, button]);
  }

  async move(to: ScreenPoint): Promise<void> {
    await this.onScreen("move", to);
    await this.jxa("move", [to.x, to.y]);
  }

  /** Positive dy scrolls down and positive dx scrolls right, by that many pixels (points), with the pointer at `at`. */
  async scroll(at: ScreenPoint, dx: number, dy: number): Promise<void> {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new Error(`scroll: (${dx}, ${dy}) is not two finite numbers`);
    await this.onScreen("scroll", at);
    // CGEvent wheel 1 is vertical, wheel 2 horizontal; a positive delta moves the content down/right, i.e. scrolls up/left.
    await this.jxa("scroll", [at.x, at.y, -Math.round(dy), -Math.round(dx)]);
  }

  async type(text: string): Promise<void> {
    if (text === "") return;
    await this.jxa("type", [], { [TEXT_ENV]: text });
  }

  async key(keys: string): Promise<void> {
    const { keycode, flags } = parseCombo(keys);
    await this.jxa("key", [keycode, flags]);
  }

  async listApps(): Promise<ComputerApp[]> {
    const apps = await this.jxa<ComputerApp[]>("listApps");
    return apps.map((a) => ({ name: String(a.name), front: a.front === true, window_title: typeof a.window_title === "string" ? a.window_title : "" }));
  }

  /**
   * Activates the app and waits until it is in front (activation is asynchronous; the script polls for up to 1.5 s, so
   * no timer runs here). The script rejects a name no running app has, and an app that never comes to the front.
   */
  async focusApp(name: string): Promise<void> {
    if (name.trim() === "") throw new Error("focusApp: the name is empty");
    await this.jxa("focusApp", [], { [APP_ENV]: name });
  }
}
