// The pointer overlay (design 05-computer-use, owner request 2026-12-05 "change the mouse pointer color"): while a
// desktop run drives, a helper process draws a click-through ring in the brand accent around the pointer and follows
// it, so the owner can tell the agent is in control. The system pointer and every macOS setting stay as they are (the
// rejected alternative, `defaults write com.apple.universalaccess`, changes the owner's own setting and can stay
// changed after a crash).
//
// The ring lives only as long as its helper, one `osascript -l JavaScript` process with a constant script, so stopping
// the overlay is stopping the process. Three things stop it: the run's end (stop() kills it), the run's lease (the
// helper exits at its own deadline, so even a run stuck in an action and never releasing the slot loses the ring), and
// this process going away (the helper exits once its parent is gone), so a crashed run leaves nothing on screen.

import { spawn } from "node:child_process";
import type { ComputerOverlay } from "../../../interfaces/computer.js";

/** The ring's colour: the accent of design-system/tokens.json, light and dark theme; the helper picks by the Mac's appearance. */
export const OVERLAY_COLOURS = { light: "#2C6A5C", dark: "#8CCDBB" } as const;

/**
 * The helper's script. Arguments: the lease in seconds, the pid of the process that started it, the light and the dark
 * colour. A borderless, transparent window that ignores the mouse (clicks go through to what is under it), above other
 * windows on every Space, holds one ring; each frame it moves the ring to the pointer. It exits at the lease's end or
 * once its parent is gone (getppid changes when the parent dies), and its window goes with it.
 */
export const OVERLAY_JXA = `
ObjC.import("Cocoa");
ObjC.import("stdlib");
ObjC.import("unistd");
function rgb(hex) {
  var n = parseInt(hex.slice(1), 16);
  return $.NSColor.colorWithSRGBRedGreenBlueAlpha(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1);
}
function run(argv) {
  var leaseSeconds = Number(argv[0]), parent = Number(argv[1]);
  var deadline = $.NSDate.dateWithTimeIntervalSinceNow(leaseSeconds);
  var style = $.NSUserDefaults.standardUserDefaults.stringForKey("AppleInterfaceStyle");
  var colour = rgb(!style.isNil() && style.js === "Dark" ? argv[3] : argv[2]);
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy(1);
  app.finishLaunching;
  var size = 36, ring = 3;
  var win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer({ origin: { x: 0, y: 0 }, size: { width: size, height: size } }, 0, 2, false);
  win.setOpaque(false);
  win.setBackgroundColor($.NSColor.clearColor);
  win.setHasShadow(false);
  win.setIgnoresMouseEvents(true);
  win.setLevel(1000);
  win.setCollectionBehavior(1 | 16 | 256);
  var view = win.contentView;
  view.setWantsLayer(true);
  view.layer.setCornerRadius(size / 2);
  view.layer.setBorderWidth(ring);
  view.layer.setBorderColor(colour.CGColor);
  win.orderFrontRegardless;
  while ($.getppid() === parent && deadline.timeIntervalSinceNow > 0) {
    var p = $.NSEvent.mouseLocation;
    win.setFrameOrigin({ x: p.x - size / 2, y: p.y - size / 2 });
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(1 / 60));
  }
  $.exit(0);
}
`;

/** The part of the helper process the overlay uses. */
export interface HelperChild {
  on(event: "exit", fn: () => void): unknown;
  on(event: "error", fn: (err: Error) => void): unknown;
  kill(): boolean;
}

/** Starts the helper `file args` in the background (no shell). Injected so tests never start a real process. */
export type HelperLauncher = (file: string, args: readonly string[]) => HelperChild;

/** The real launcher: no stdio, and it does not keep this process alive. */
const spawnHelper: HelperLauncher = (file, args) => {
  const child = spawn(file, [...args], { stdio: "ignore" });
  child.unref();
  return child;
};

export interface OverlayDeps {
  launch?: HelperLauncher;
  /** The pid the helper watches; default this process. */
  pid?: number;
}

/** Starts and stops the helper; at most one ring is on screen, a new start stops the one before. */
export class PointerOverlay {
  private readonly launch: HelperLauncher;
  private readonly pid: number;
  private current: ComputerOverlay | null = null;

  constructor(deps: OverlayDeps = {}) {
    this.launch = deps.launch ?? spawnHelper;
    this.pid = deps.pid ?? process.pid;
  }

  /** Shows the ring for at most `lease_ms` (whole seconds, rounded up); the answered stop() ends it sooner. */
  async start(lease_ms: number): Promise<ComputerOverlay> {
    await this.current?.stop();
    const seconds = String(Math.max(1, Math.ceil(lease_ms / 1000)));
    const child = this.launch("osascript", ["-l", "JavaScript", "-e", OVERLAY_JXA, seconds, String(this.pid), OVERLAY_COLOURS.light, OVERLAY_COLOURS.dark]);
    let live = true;
    const ended = () => {
      live = false;
      if (this.current === overlay) this.current = null;
    };
    const overlay: ComputerOverlay = {
      stop: async () => {
        if (!live) return;
        ended();
        child.kill();
      },
    };
    // The helper gone for any reason (its deadline, its parent, a crash) is the ring gone: nothing is left to stop.
    child.on("exit", ended);
    child.on("error", ended);
    this.current = overlay;
    return overlay;
  }
}
