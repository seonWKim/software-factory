// The Computer port (design 05-computer-use): the owner's desktop as the run loop (src/computer/computer-run.ts) acts on
// it. Selected by `plugins.computer`; optional, no default: left out, no plugin is built and computer.run refuses. Plain
// values only, so a plugin for any OS fits and a fake (tests/helpers/fake-computer.ts) needs no screen. Every plugin
// passes the shared contract in src/computer/computer-contract.ts. A plugin never scans or checks the skip list: the run
// loop does that before each action and before anything it answers reaches the model.

/** A point on the screen, in the screenshot's pixels from its top-left corner. */
export interface ScreenPoint {
  x: number;
  y: number;
}

/** The whole screen as an image: a PNG as base64 text, and its size in pixels. */
export interface Screenshot {
  image: string;
  width: number;
  height: number;
}

/** A running app: its name as the OS shows it, whether it is in front, and its front window's title ('' when none). */
export interface ComputerApp {
  name: string;
  front: boolean;
  window_title: string;
}

export type MouseButton = "left" | "right";

/** What shows the owner that a run drives the desktop, while it is on screen; stop() takes it away and is safe to call twice. */
export interface ComputerOverlay {
  stop(): Promise<void>;
}

export interface Computer {
  /** The whole screen now. */
  screenshot(): Promise<Screenshot>;
  /** One click at `at`; rejects for a point off the screen. */
  click(at: ScreenPoint, button?: MouseButton): Promise<void>;
  /** Types `text` into the app in front, as keystrokes. */
  type(text: string): Promise<void>;
  /** Presses one key or chord, such as `return` or `cmd+s`. */
  key(keys: string): Promise<void>;
  /** Scrolls by `dx` and `dy` pixels with the pointer at `at`; rejects for a point off the screen. */
  scroll(at: ScreenPoint, dx: number, dy: number): Promise<void>;
  /** Moves the pointer to `to`; rejects for a point off the screen. */
  move(to: ScreenPoint): Promise<void>;
  /** The running apps with a window; at most one is in front. */
  listApps(): Promise<ComputerApp[]>;
  /** Brings the running app of this name to the front; rejects for a name no running app has. */
  focusApp(name: string): Promise<void>;
  /**
   * Optional: shows that a run drives the desktop (the macos plugin: a ring around the pointer). The run loop calls it
   * only after it holds the run slot, with the slot's lease; the overlay ends at stop() or when the lease ends, whichever
   * is first. A plugin without it shows nothing.
   */
  startOverlay?(lease_ms: number): Promise<ComputerOverlay>;
}
