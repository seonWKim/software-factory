// A Computer with no screen (design 05-computer-use): a fixed screen size and image, a list of running apps, and a
// record of every call and every keystroke, so a test sees what the run loop did and did not do.

import type { Computer, ComputerApp, MouseButton, ScreenPoint, Screenshot } from "../../src/interfaces/computer.js";

/** A 1x1 PNG as base64. */
export const FAKE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export class FakeComputer implements Computer {
  /** Every call, in order, as `<method>` or `<method> <argument>`. */
  readonly calls: string[] = [];
  /** Every typed text and pressed key, in order. */
  readonly keystrokes: string[] = [];
  apps: ComputerApp[];
  image: string;
  readonly width = 1440;
  readonly height = 900;

  constructor(opts: { apps?: ComputerApp[]; image?: string } = {}) {
    this.apps = opts.apps ?? [
      { name: "Finder", front: true, window_title: "Downloads" },
      { name: "Notes", front: false, window_title: "Groceries" },
    ];
    this.image = opts.image ?? FAKE_PNG;
  }

  async screenshot(): Promise<Screenshot> {
    this.calls.push("screenshot");
    return { image: this.image, width: this.width, height: this.height };
  }

  async click(at: ScreenPoint, button: MouseButton = "left"): Promise<void> {
    this.onScreen(at);
    this.calls.push(`click ${at.x},${at.y} ${button}`);
  }

  async type(text: string): Promise<void> {
    this.calls.push("type");
    this.keystrokes.push(text);
  }

  async key(keys: string): Promise<void> {
    this.calls.push(`key ${keys}`);
    this.keystrokes.push(keys);
  }

  async scroll(at: ScreenPoint, dx: number, dy: number): Promise<void> {
    this.onScreen(at);
    this.calls.push(`scroll ${at.x},${at.y} ${dx},${dy}`);
  }

  async move(to: ScreenPoint): Promise<void> {
    this.onScreen(to);
    this.calls.push(`move ${to.x},${to.y}`);
  }

  async listApps(): Promise<ComputerApp[]> {
    this.calls.push("listApps");
    return this.apps.map((a) => ({ ...a }));
  }

  async focusApp(name: string): Promise<void> {
    if (!this.apps.some((a) => a.name === name)) throw new Error(`no running app is named ${name}`);
    this.calls.push(`focusApp ${name}`);
    this.apps = this.apps.map((a) => ({ ...a, front: a.name === name }));
  }

  /** The calls that act on the desktop: everything but the reads the run loop makes to check the app in front. */
  actions(): string[] {
    return this.calls.filter((c) => c !== "listApps");
  }

  private onScreen(p: ScreenPoint): void {
    if (p.x < 0 || p.y < 0 || p.x >= this.width || p.y >= this.height) throw new Error(`(${p.x}, ${p.y}) is off the screen`);
  }
}
