// Building the macOS Computer (owner decision 2026-12-05: "open the pane, and name it in the refusal"). The plugin needs
// two macOS permissions: Accessibility (to post clicks, keys and typing) and Screen Recording (to take screenshots and
// read the window titles the skip list matches banks against). A missing one never stops the factory from starting:
// the build only logs which is missing, opens nothing, and answers a Computer behind a permission gate. computer.run
// is where it refuses: each action but listApps asks the gate first, and while a permission is missing the gate opens
// System Settings at the first missing pane and rejects, naming each missing permission, its pane and the app that must
// hold it. The run loop stops the run at that step with that reason, so one refused run opens the pane once.
//
// Both permissions belong to the app that runs the factory (Terminal, iTerm, cmux, the Gongbang desktop app), not to
// node or osascript: macOS charges a child process to the app that started it. Every dependency is injectable, so
// tests check the refusal without a Mac.
//
// Off macOS (a Linux CI host with the checked-in plugins.computer "macos", say) the same rule holds: the build logs why
// and answers a Computer whose every action refuses with that reason, so the factory still starts.

import type { Logger } from "../../../shared/log.js";
import type { Computer, ComputerApp, ComputerOverlay, MouseButton, ScreenPoint, Screenshot } from "../../../interfaces/computer.js";
import { type Exec, MacosComputer, type MacosDeps, execFileExec } from "./macos-driver.js";
import { JXA } from "./jxa.js";
import { type OverlayDeps, PointerOverlay } from "./overlay.js";

export interface Permission {
  name: "Accessibility" | "Screen Recording";
  /** What it lets the plugin do, for the refusal. */
  for: string;
  /** Where the owner turns it on. */
  pane: string;
  /** The System Settings deep link that opens that pane. */
  url: string;
}

export const ACCESSIBILITY: Permission = {
  name: "Accessibility",
  for: "to click and type",
  pane: "System Settings > Privacy & Security > Accessibility",
  url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
};

export const SCREEN_RECORDING: Permission = {
  name: "Screen Recording",
  for: "to take screenshots and read window titles",
  pane: "System Settings > Privacy & Security > Screen Recording (Screen & System Audio Recording on macOS 15 and later)",
  url: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
};

/** The permissions the JXA `permissions` action reports missing, Accessibility first. */
async function missingPermissions(exec: Exec): Promise<Permission[]> {
  const { stdout } = await exec("osascript", ["-l", "JavaScript", "-e", JXA, "permissions"]);
  const got = JSON.parse(stdout.trim()) as { accessibility?: unknown; screenRecording?: unknown };
  return [...(got.accessibility === true ? [] : [ACCESSIBILITY]), ...(got.screenRecording === true ? [] : [SCREEN_RECORDING])];
}

/** Who must hold the permissions. `starter` is the bundle id of the app that started this process, when known. */
function holder(starter: string | undefined): string {
  return starter ? `the app that runs the factory (here ${starter})` : "the app that runs the factory (Terminal, iTerm, cmux or the Gongbang desktop app)";
}

/** The refusal for `missing` (never empty): each permission, its pane, who must hold it, and whether a pane opened. */
export function refusal(missing: readonly Permission[], starter: string | undefined, opened: Permission | null): string {
  const which = missing.map((p) => `${p.name} (${p.for})`).join(" and ");
  const where = missing.map((p) => p.pane).join("; and ");
  return (
    `the "macos" computer plugin needs ${which}. Turn ${missing.length > 1 ? "them" : "it"} on in ${where}, ` +
    `for ${holder(starter)}, not for node or osascript: macOS gives a child process the permission of the app that started it. ` +
    `Then quit and reopen that app and restart the factory.` +
    (opened ? ` System Settings was opened at ${opened.name}.` : "")
  );
}

interface GateDeps {
  exec: Exec;
  /** Opens a System Settings deep link; failures are ignored (the refusal still names the pane). */
  open: (url: string) => Promise<void>;
  /** The bundle id of the app that started this process (macOS sets __CFBundleIdentifier for it). */
  starter: string | undefined;
}

/** What GatedComputer asks before an action: resolves to let it run, rejects with why it may not. */
export interface Gate {
  require(): Promise<void>;
  /** Whether an action may run now, asked before the overlay; opens nothing and never rejects. */
  allowed(): Promise<boolean>;
}

/** The refusal on a host that is not macOS. */
const offMacos = (platform: string): string =>
  `the "macos" computer plugin runs only on macOS (this host is ${platform}); computer.run refuses here`;

/** The gate off macOS: every action refuses with `reason`; it checks, opens and runs nothing. */
class RefuseGate implements Gate {
  constructor(private readonly reason: string) {}
  require(): Promise<void> { return Promise.reject(new Error(this.reason)); }
  allowed(): Promise<boolean> { return Promise.resolve(false); }
}

/** Checks both permissions before an action; once both have been seen on, it stops asking. */
class PermissionGate implements Gate {
  private granted = false;

  constructor(private readonly d: GateDeps) {}

  /** The permissions missing now; [] once both have been seen on. Opens nothing. */
  async missing(): Promise<Permission[]> {
    if (this.granted) return [];
    const missing = await missingPermissions(this.d.exec);
    this.granted = missing.length === 0;
    return missing;
  }

  /** True while both are on; false while one is missing or the check fails. Opens nothing. */
  allowed(): Promise<boolean> {
    return this.missing().then((m) => m.length === 0, () => false);
  }

  /** Resolves while both are on. Else opens the first missing pane, once, and rejects with the refusal. */
  async require(): Promise<void> {
    const missing = await this.missing().catch((e: Error) => {
      throw new Error(`the "macos" computer plugin could not check its macOS permissions: ${e.message}`);
    });
    if (missing.length === 0) return;
    const first = missing[0]!;
    const opened = await this.d.open(first.url).then(() => first, () => null);
    throw new Error(refusal(missing, this.d.starter, opened));
  }
}

/**
 * The Computer computer.run gets: every action asks the gate first, except listApps, which the run loop calls before
 * each action for the skip list and which needs no permission (without Screen Recording the titles are ''; every
 * other action then refuses, so a bank window the list cannot see is never acted on). The overlay starts only while
 * the gate allows actions, so a run refused for a missing permission never shows it; off macOS there is none.
 */
export class GatedComputer implements Computer {
  constructor(
    private readonly inner: Computer,
    private readonly gate: Gate,
    private readonly overlay: PointerOverlay | null = null,
  ) {}

  private async gated<T>(act: () => Promise<T>): Promise<T> {
    await this.gate.require();
    return act();
  }

  screenshot(): Promise<Screenshot> { return this.gated(() => this.inner.screenshot()); }
  click(at: ScreenPoint, button?: MouseButton): Promise<void> { return this.gated(() => this.inner.click(at, button)); }
  type(text: string): Promise<void> { return this.gated(() => this.inner.type(text)); }
  key(keys: string): Promise<void> { return this.gated(() => this.inner.key(keys)); }
  scroll(at: ScreenPoint, dx: number, dy: number): Promise<void> { return this.gated(() => this.inner.scroll(at, dx, dy)); }
  move(to: ScreenPoint): Promise<void> { return this.gated(() => this.inner.move(to)); }
  listApps(): Promise<ComputerApp[]> { return this.inner.listApps(); }
  focusApp(name: string): Promise<void> { return this.gated(() => this.inner.focusApp(name)); }

  async startOverlay(lease_ms: number): Promise<ComputerOverlay> {
    if (this.overlay === null || !(await this.gate.allowed())) return NO_OVERLAY;
    return this.overlay.start(lease_ms);
  }
}

/** What startOverlay answers when it shows nothing. */
const NO_OVERLAY: ComputerOverlay = { stop: async () => undefined };

interface BuildDeps extends MacosDeps {
  /** The overlay's helper launcher and watched pid (overlay.ts); default a real osascript and this process. */
  overlay?: OverlayDeps;
  platform?: string;
  open?: (url: string) => Promise<void>;
  starter?: string | undefined;
  /** Where the build notes a missing permission at startup; default one JSON line on stderr. */
  log?: Pick<Logger, "warn">;
}

/** The default log: one JSON line per warning on stderr, as the factory's other components write. */
const STDERR_LOG: Pick<Logger, "warn"> = {
  warn: (msg) => void process.stderr.write(`${JSON.stringify({ level: "warn", component: "computer", msg })}\n`),
};

/**
 * The plugin's factory. It always builds, so startup never fails over it. Off macOS it logs why once and answers a
 * Computer whose every action, listApps too, refuses with that reason and runs nothing. On macOS a missing permission
 * is logged, not thrown, and the answered Computer refuses each action until it is on.
 */
export async function buildMacosComputer(deps: BuildDeps = {}): Promise<GatedComputer> {
  const platform = deps.platform ?? process.platform;
  const log = deps.log ?? STDERR_LOG;
  if (platform !== "darwin") {
    const reason = offMacos(platform);
    log.warn(reason);
    // listApps skips the gate, so the driver's exec refuses too: no osascript is ever run on this host.
    const refuse: Exec = async () => { throw new Error(reason); };
    return new GatedComputer(new MacosComputer({ ...deps, exec: refuse }), new RefuseGate(reason));
  }
  const exec = deps.exec ?? execFileExec;
  const starter = "starter" in deps ? deps.starter : process.env.__CFBundleIdentifier;
  const gate = new PermissionGate({ exec, starter, open: deps.open ?? (async (url) => void (await exec("open", [url]))) });
  const missing = await gate.missing().catch((e: Error) => {
    log.warn(`the "macos" computer plugin could not check its macOS permissions; computer.run checks again: ${e.message}`);
    return [];
  });
  if (missing.length > 0) log.warn(`computer.run refuses until this is fixed: ${refusal(missing, starter, null)}`);
  return new GatedComputer(new MacosComputer({ ...deps, exec }), gate, new PointerOverlay(deps.overlay));
}
