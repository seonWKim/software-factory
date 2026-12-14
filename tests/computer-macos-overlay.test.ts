import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runComputer, runComputerGoal } from "../src/computer/computer-run.js";
import { buildMacosComputer } from "../src/computer/plugins/macos/macos-build.js";
import type { Exec } from "../src/computer/plugins/macos/macos-driver.js";
import { OVERLAY_COLOURS, OVERLAY_JXA, PointerOverlay, type HelperChild, type HelperLauncher } from "../src/computer/plugins/macos/overlay.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { newStore } from "./helpers/store.js";

// The macOS pointer overlay (design 05-computer-use): a helper-drawn, click-through ring in the accent colour that
// follows the pointer while a desktop run drives. No live desktop: the helper process is a fake child, its launcher
// records each start, and the fake keeps the helper script's deadline (its lease argument) on a FakeClock.

/** A fake helper process: kill() records the kill and exits it, as a killed process does. */
class FakeHelper implements HelperChild {
  kills = 0;
  private readonly exits: (() => void)[] = [];
  on(event: "exit", fn: () => void): this;
  on(event: "error", fn: (err: Error) => void): this;
  on(event: "exit" | "error", fn: (() => void) | ((err: Error) => void)): this {
    if (event === "exit") this.exits.push(fn as () => void);
    return this;
  }
  kill(): boolean {
    this.kills++;
    this.exit();
    return true;
  }
  /** The process ends on its own (its deadline, its parent gone, a crash). */
  exit(): void {
    for (const fn of this.exits.splice(0)) fn();
  }
}

/**
 * A launcher that records each helper it starts. Each fake helper exits at its deadline on `clock`, the lease in
 * seconds it was given after the script (as the script's run(argv) reads argv[0]).
 */
function launcher(clock = new FakeClock()): { launch: HelperLauncher; started: { file: string; args: readonly string[]; child: FakeHelper }[] } {
  const started: { file: string; args: readonly string[]; child: FakeHelper }[] = [];
  return {
    started,
    launch: (file, args) => {
      const child = new FakeHelper();
      started.push({ file, args, child });
      void clock.sleep(Number(args[4]) * 1000).then(() => child.exit());
      return child;
    },
  };
}

/** A fake Mac behind the driver's exec: both permissions as given, a 1440x900 display, Finder in front. */
function fakeExec(permissions = { accessibility: true, screenRecording: true }, hold?: Promise<void>): Exec {
  return async (file, args) => {
    if (file !== "osascript") return { stdout: "" };
    switch (args[4]) {
      case "permissions": return { stdout: JSON.stringify(permissions) };
      case "display": return { stdout: JSON.stringify({ width: 1440, height: 900 }) };
      case "listApps": return { stdout: JSON.stringify([{ name: "Finder", front: true, window_title: "" }]) };
      case "click": if (hold) await hold; return { stdout: "null" };
      default: return { stdout: "null" };
    }
  };
}

const quiet = { warn: () => undefined };

async function setup(o: { permissions?: { accessibility: boolean; screenRecording: boolean }; hold?: Promise<void>; platform?: string } = {}) {
  const clock = new FakeClock("2026-12-05T10:00:00.000Z");
  const { store } = await newStore(clock);
  const helpers = launcher(clock);
  const computer = await buildMacosComputer({
    platform: o.platform ?? "darwin", exec: fakeExec(o.permissions, o.hold), open: async () => undefined, starter: undefined, log: quiet,
    overlay: { launch: helpers.launch, pid: 4242 },
  });
  const deps = { computer, store, scanner: new PatternEgressScanner(async () => []) };
  return { clock, store, helpers, computer, deps };
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise((r) => setImmediate(r));

describe("macOS overlay: a ring in the accent colour that follows the pointer", () => {
  it("the colours are the accent of design-system/tokens.json, light and dark", () => {
    const tokens = JSON.parse(readFileSync(join(import.meta.dirname, "..", "design-system", "tokens.json"), "utf8")) as { colors: Record<"light" | "dark", { accent: string }> };
    expect(OVERLAY_COLOURS).toEqual({ light: tokens.colors.light.accent, dark: tokens.colors.dark.accent });
    expect(OVERLAY_COLOURS).toEqual({ light: "#2C6A5C", dark: "#8CCDBB" });
  });

  it("the helper's window lets clicks through, sits above other windows, and moves the ring to the pointer each frame", () => {
    expect(OVERLAY_JXA).toContain("setIgnoresMouseEvents(true)");
    expect(OVERLAY_JXA).toContain("setBorderColor(colour.CGColor)");
    expect(OVERLAY_JXA).toContain("$.NSEvent.mouseLocation");
    expect(OVERLAY_JXA).toContain("win.setFrameOrigin(");
    expect(OVERLAY_JXA).toContain('stringForKey("AppleInterfaceStyle")');
    // The system pointer and the owner's accessibility settings are never touched.
    expect(OVERLAY_JXA).not.toContain("universalaccess");
  });

  it("a confirmed run starts one helper with the lease, this process's pid and both colours, and stops it when the run is done", async () => {
    const { helpers, deps } = await setup();
    const r = await runComputer({ ...deps, lease_ms: 90_000 }, [{ kind: "click", x: 10, y: 10 }, { kind: "move", x: 20, y: 20 }], true);
    expect(r).toMatchObject({ status: "done" });
    expect(helpers.started.map((s) => [s.file, ...s.args])).toEqual([
      ["osascript", "-l", "JavaScript", "-e", OVERLAY_JXA, "90", "4242", "#2C6A5C", "#8CCDBB"],
    ]);
    expect(helpers.started[0]!.child.kills).toBe(1);
  });

  it("is on while the actions run, not only around them", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const { helpers, deps } = await setup({ hold });
    const run = runComputer(deps, [{ kind: "click", x: 10, y: 10 }], true);
    await settle();
    expect(helpers.started).toHaveLength(1);
    expect(helpers.started[0]!.child.kills).toBe(0);
    release();
    expect(await run).toMatchObject({ status: "done" });
    expect(helpers.started[0]!.child.kills).toBe(1);
  });

  it("stops when the run fails at an action", async () => {
    const { helpers, deps } = await setup();
    const r = await runComputer(deps, [{ kind: "click", x: 5000, y: 10 }], true);
    expect(r).toMatchObject({ status: "stopped" });
    expect((r as { reason: string }).reason).toContain("off the screen");
    expect(helpers.started).toHaveLength(1);
    expect(helpers.started[0]!.child.kills).toBe(1);
  });

  it("stops when a run is cancelled part way (a guard stops it before its action)", async () => {
    const { helpers, deps } = await setup();
    const r = await runComputer(deps, [{ kind: "focus_app", app: "1Password" }], true);
    expect(r).toMatchObject({ status: "stopped" });
    expect(helpers.started).toHaveLength(1);
    expect(helpers.started[0]!.child.kills).toBe(1);
  });

  it("a goal run starts it once it holds the slot and stops it when it stops, before the slot is free", async () => {
    const { helpers, deps, clock, store } = await setup();
    const r = await runComputerGoal({ ...deps, llm: null, clock }, { run_id: "cg_1", goal: "open notes", step_cap: 5, time_cap_ms: 60_000, actor_id: "owner" });
    expect(r).toMatchObject({ status: "stopped" });
    expect(helpers.started).toHaveLength(1);
    expect(helpers.started[0]!.child.kills).toBe(1);
    expect(await store.claimComputerRun({ run_id: "next", lease_ms: 1000 })).toBe(true);
  });

  it("stops when the run's lease ends, even while the run still holds the slot and never releases it", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const { helpers, deps, clock, store } = await setup({ hold });
    const exited: number[] = [];
    const run = runComputer({ ...deps, lease_ms: 60_000 }, [{ kind: "click", x: 10, y: 10 }], true);
    await settle();
    const helper = helpers.started[0]!;
    helper.child.on("exit", () => void exited.push(clock.now().getTime()));
    // The helper is given the run's lease as its deadline.
    expect(helper.args[4]).toBe("60");
    clock.advance(59_999);
    await settle();
    expect(exited).toEqual([]);
    clock.advance(1);
    await settle();
    expect(exited).toHaveLength(1);
    expect(helper.child.kills).toBe(0);
    // The run is still in its action: it never released the slot, and the ring is already gone.
    expect(await store.claimComputerRun({ run_id: "late", lease_ms: 1000 })).toBe(true);
    release();
    await run;
    // The run's own stop afterwards has nothing left to kill.
    expect(helper.child.kills).toBe(0);
  });

  it("the lease in whole seconds, rounded up, at least one", async () => {
    const helpers = launcher();
    const overlay = new PointerOverlay({ launch: helpers.launch, pid: 7 });
    await (await overlay.start(1500)).stop();
    await (await overlay.start(10)).stop();
    expect(helpers.started.map((s) => s.args[4])).toEqual(["2", "1"]);
  });

  it("the helper also ends itself at the lease and when its parent process is gone", () => {
    expect(OVERLAY_JXA).toContain("$.NSDate.dateWithTimeIntervalSinceNow(leaseSeconds)");
    expect(OVERLAY_JXA).toContain("$.getppid() === parent");
    expect(OVERLAY_JXA).toContain("$.exit(0)");
  });
});

describe("macOS overlay: stopped with the helper process", () => {
  it("a helper that exits on its own (a crash, its parent gone) ends the overlay: the run's stop has nothing left to kill", async () => {
    const helpers = launcher();
    const overlay = new PointerOverlay({ launch: helpers.launch, pid: 7 });
    const shown = await overlay.start(30_000);
    helpers.started[0]!.child.exit();
    await shown.stop();
    expect(helpers.started[0]!.child.kills).toBe(0);
    // A next run starts a fresh helper.
    await overlay.start(30_000);
    expect(helpers.started).toHaveLength(2);
  });

  it("one ring at a time: a new start stops the helper before it", async () => {
    const helpers = launcher();
    const overlay = new PointerOverlay({ launch: helpers.launch, pid: 7 });
    await overlay.start(30_000);
    await overlay.start(30_000);
    expect(helpers.started.map((s) => s.child.kills)).toEqual([1, 0]);
  });

  it("a run whose overlay helper fails to start still runs, and stops nothing it did not start", async () => {
    const { deps } = await setup();
    vi.spyOn(deps.computer, "startOverlay").mockRejectedValue(new Error("osascript missing"));
    expect(await runComputer(deps, [{ kind: "move", x: 1, y: 1 }], true)).toMatchObject({ status: "done" });
  });
});

describe("macOS overlay: never shown for a refused run", () => {
  it("not without confirm (the plan only)", async () => {
    const { helpers, deps } = await setup();
    expect(await runComputer(deps, [{ kind: "click", x: 1, y: 1 }], false)).toMatchObject({ status: "planned" });
    expect(helpers.started).toEqual([]);
  });

  it("not when no plugin is selected", async () => {
    const { helpers, deps } = await setup();
    expect(await runComputer({ ...deps, computer: null }, [{ kind: "click", x: 1, y: 1 }], true)).toMatchObject({ status: 404 });
    expect(helpers.started).toEqual([]);
  });

  it("not when another run holds the slot: the run is queued", async () => {
    const { helpers, deps, store } = await setup();
    expect(await store.claimComputerRun({ run_id: "other", lease_ms: 60_000 })).toBe(true);
    expect(await runComputer(deps, [{ kind: "click", x: 1, y: 1 }], true)).toMatchObject({ status: "queued", position: 0 });
    expect(await runComputerGoal({ ...deps, llm: null, clock: new FakeClock() }, { run_id: "cg_2", goal: "g", step_cap: 1, time_cap_ms: 60_000, actor_id: "owner" })).toMatchObject({ status: "queued", position: 1 });
    expect(helpers.started).toEqual([]);
  });

  it("not when a macOS permission is missing: the run refuses as before, naming it", async () => {
    const { helpers, deps } = await setup({ permissions: { accessibility: false, screenRecording: true } });
    const r = await runComputer(deps, [{ kind: "click", x: 1, y: 1 }], true);
    expect(r).toMatchObject({ status: "stopped" });
    expect((r as { reason: string }).reason).toContain("Accessibility");
    expect(helpers.started).toEqual([]);
  });

  it("off macOS: desktop actions are refused as before and no overlay helper is started", async () => {
    const { helpers, deps } = await setup({ platform: "linux" });
    const r = await runComputer(deps, [{ kind: "click", x: 1, y: 1 }], true);
    expect(r).toMatchObject({ status: "stopped" });
    expect((r as { reason: string }).reason).toContain("runs only on macOS");
    await expect(deps.computer.click({ x: 1, y: 1 })).rejects.toThrow("runs only on macOS");
    expect(helpers.started).toEqual([]);
  });
});
