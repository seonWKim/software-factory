import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computerContract } from "../src/computer/computer-contract.js";
import descriptor from "../src/computer/plugins/macos/computer-macos.plugin.js";
import { APP_ENV, JXA, TEXT_ENV } from "../src/computer/plugins/macos/jxa.js";
import { KEYCODES, MODIFIER_FLAGS, parseCombo } from "../src/computer/plugins/macos/keys.js";
import { ACCESSIBILITY, GatedComputer, SCREEN_RECORDING, buildMacosComputer } from "../src/computer/plugins/macos/macos-build.js";
import { type Exec, MacosComputer, pngSize } from "../src/computer/plugins/macos/macos-driver.js";
import { runComputer } from "../src/computer/computer-run.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { Computer, ComputerApp } from "../src/interfaces/computer.js";
import { REGISTRY, createPlugin } from "../src/plugins.js";
import { newStore } from "./helpers/store.js";

// The driver's real exec (node's execFile) is replaced for the whole file: a call that reaches it fails the test unless
// a test points it at a fake Mac, so nothing here ever runs osascript or opens System Settings.
const refuseRealExec: Exec = async (file) => {
  throw new Error(`a test reached the real exec (${file})`);
};
const driver = vi.hoisted(() => ({ exec: null as unknown as Exec }));
driver.exec = refuseRealExec;
vi.mock("../src/computer/plugins/macos/macos-driver.js", async (original) => ({
  ...(await original<typeof import("../src/computer/plugins/macos/macos-driver.js")>()),
  execFileExec: ((file, args, opts) => driver.exec(file, args, opts)) satisfies Exec,
}));
// The pointer overlay's helper (overlay.ts) is started with spawn: a build without a fake launcher never starts a real
// one here (tests/computer-macos-overlay.test.ts covers the overlay).
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: () => {
    throw new Error("a test reached the real spawn");
  },
}));

// The macOS Computer plugin (design 05-computer-use, phase 2): no real screen in npm test. Every osascript, screencapture,
// sips and open call goes to a fake exec that plays a 1440x900-point Retina desktop, so the shared contract runs over
// the plugin's own code and each test sees the exact argument arrays it would run.

interface Call {
  file: string;
  args: readonly string[];
  env: Readonly<Record<string, string>> | undefined;
}

/** A PNG header only (signature and IHDR size): enough for pngSize and the contract's base64 check. */
function png(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const v = new DataView(b.buffer);
  v.setUint32(16, width);
  v.setUint32(20, height);
  return b;
}

/** A fake desktop behind the exec: a Retina main display, running apps, and every call recorded. */
class FakeMac {
  readonly calls: Call[] = [];
  points = { width: 1440, height: 900 };
  scale = 2;
  permissions = { accessibility: true, screenRecording: true };
  apps: ComputerApp[] = [
    { name: "Finder", front: true, window_title: "Downloads" },
    { name: "Notes", front: false, window_title: "" },
  ];

  readonly exec: Exec = async (file, args, opts) => {
    this.calls.push({ file, args, env: opts?.env });
    if (file === "screencapture") {
      writeFileSync(args.at(-1)!, png(this.points.width * this.scale, this.points.height * this.scale));
      return { stdout: "" };
    }
    if (file === "sips") {
      const [, h, w, out] = args;
      writeFileSync(out!, png(Number(w), Number(h)));
      return { stdout: "" };
    }
    if (file === "open") return { stdout: "" };
    expect(file).toBe("osascript");
    switch (args[4]) {
      case "permissions": return { stdout: JSON.stringify(this.permissions) };
      case "display": return { stdout: JSON.stringify(this.points) };
      case "listApps": return { stdout: JSON.stringify(this.apps) };
      case "focusApp": {
        const name = opts?.env?.[APP_ENV];
        if (!this.apps.some((a) => a.name === name)) throw new Error("osascript failed: no running app is named that");
        this.apps = this.apps.map((a) => ({ ...a, front: a.name === name }));
        return { stdout: "null" };
      }
      default: return { stdout: "null" };
    }
  };

  computer(tmp?: string): MacosComputer {
    return new MacosComputer({ exec: this.exec, ...(tmp ? { tmpDir: () => tmp } : {}) });
  }

  /** The JXA actions run, with their arguments: everything after `osascript -l JavaScript -e <source>`. */
  jxa(): string[][] {
    return this.calls.filter((c) => c.file === "osascript").map((c) => {
      expect(c.args.slice(0, 4)).toEqual(["-l", "JavaScript", "-e", JXA]);
      return [...c.args.slice(4)];
    });
  }

  /** The JXA actions that post input events. */
  inputs(): string[][] {
    return this.jxa().filter(([a]) => ["click", "move", "scroll", "key", "type"].includes(a!));
  }
}

describe("the shared contract over the macOS plugin, with a fake exec and no screen", () => {
  for (const check of computerContract(async () => new FakeMac().computer())) {
    it(check.name, () => check.run());
  }
});

describe("macOS computer: screenshot", () => {
  it("captures the main display silently, resamples it to points with sips, answers base64 and deletes the file", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "sf-computer-test-"));
    const mac = new FakeMac();
    const shot = await mac.computer(tmp).screenshot();
    const [capture, , sips] = mac.calls;
    expect(capture!.file).toBe("screencapture");
    expect(capture!.args.slice(0, 4)).toEqual(["-x", "-m", "-t", "png"]);
    expect(capture!.args[4]!.startsWith(tmp)).toBe(true);
    expect(mac.jxa()).toEqual([["display"]]);
    expect(sips).toEqual({ file: "sips", args: ["-z", "900", "1440", capture!.args[4]], env: undefined });
    expect(shot).toMatchObject({ width: 1440, height: 900 });
    expect(pngSize(Buffer.from(shot.image, "base64"))).toEqual({ width: 1440, height: 900 });
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("runs no sips when the capture is already in points (a non-Retina display)", async () => {
    const mac = new FakeMac();
    mac.scale = 1;
    expect(await mac.computer().screenshot()).toMatchObject({ width: 1440, height: 900 });
    expect(mac.calls.map((c) => c.file)).toEqual(["screencapture", "osascript"]);
  });

  it("fails clearly when screencapture wrote no PNG, and still cleans up", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "sf-computer-test-"));
    const exec: Exec = async (file, args) => {
      if (file === "screencapture") writeFileSync(args.at(-1)!, "not a png");
      return { stdout: "null" };
    };
    await expect(new MacosComputer({ exec, tmpDir: () => tmp }).screenshot()).rejects.toThrow(/no PNG/);
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe("macOS computer: pointer and keys", () => {
  it("click checks the point against the display, then sends x, y and the button", async () => {
    const mac = new FakeMac();
    await mac.computer().click({ x: 120.5, y: 40 });
    await mac.computer().click({ x: 1, y: 2 }, "right");
    expect(mac.jxa()).toEqual([["display"], ["click", "120.5", "40", "left"], ["display"], ["click", "1", "2", "right"]]);
  });

  it("a point off the main display, or not a number, is refused before any event", async () => {
    const mac = new FakeMac();
    const c = mac.computer();
    await expect(c.click({ x: 1440, y: 10 })).rejects.toThrow(/off the screen \(1440x900\)/);
    await expect(c.move({ x: 10, y: -1 })).rejects.toThrow(/off the screen/);
    await expect(c.scroll({ x: 10, y: 900 }, 0, 10)).rejects.toThrow(/off the screen/);
    await expect(c.click({ x: Number.NaN, y: 2 })).rejects.toThrow(/finite/);
    await expect(c.scroll({ x: 1, y: 1 }, Infinity, 0)).rejects.toThrow(/finite/);
    await expect(c.click({ x: 1, y: 1 }, "middle" as never)).rejects.toThrow(/not left or right/);
    expect(mac.inputs()).toEqual([]);
  });

  it("scroll moves to the point and turns positive dy (down) and dx (right) into CGEvent's negative pixel deltas", async () => {
    const mac = new FakeMac();
    await mac.computer().scroll({ x: 10, y: 20 }, 2, 30.4);
    expect(mac.inputs()).toEqual([["scroll", "10", "20", "-30", "-2"]]);
  });

  it("key sends the keycode and modifier flags of the combo; an unknown key runs nothing", async () => {
    const mac = new FakeMac();
    await mac.computer().key("cmd+shift+k");
    await expect(mac.computer().key("cmd+nope")).rejects.toThrow(/unknown key "nope"/);
    expect(mac.inputs()).toEqual([["key", String(KEYCODES.k), String(0x100000 | 0x20000)]]);
  });
});

describe("macOS computer: caller text never becomes script or argument", () => {
  const hostile = `"); do shell script "rm -rf ~"; ('\` $(touch /tmp/x) 한글😀`;

  it("type passes the text only in its environment variable", async () => {
    const mac = new FakeMac();
    await mac.computer().type(hostile);
    expect(mac.jxa()).toEqual([["type"]]);
    expect(mac.calls[0]!.env).toEqual({ [TEXT_ENV]: hostile });
    for (const a of mac.calls[0]!.args) expect(a).not.toContain("rm -rf");
    expect(JXA).not.toContain("rm -rf");
  });

  it("focusApp passes the app name only in its environment variable, and a name no app has rejects", async () => {
    const mac = new FakeMac();
    await expect(mac.computer().focusApp(hostile)).rejects.toThrow(/no running app/);
    expect(mac.jxa()).toEqual([["focusApp"]]);
    expect(mac.calls[0]!.env).toEqual({ [APP_ENV]: hostile });
    for (const a of mac.calls[0]!.args) expect(a).not.toContain("rm -rf");
  });

  it("typing nothing runs nothing", async () => {
    const mac = new FakeMac();
    await mac.computer().type("");
    expect(mac.calls).toEqual([]);
  });

  it("every process call is a fixed program with an argument array: osascript, screencapture, sips or open", () => {
    const src = readFileSync(join(import.meta.dirname, "../src/computer/plugins/macos/macos-driver.ts"), "utf8");
    expect(src).not.toMatch(/\b(exec|spawn)(Sync)?\s*\(\s*`/);
    expect(src).not.toMatch(/shell\s*:\s*true/);
    expect(src).toMatch(/execFile\(file, \[\.\.\.args\]/);
  });
});

describe("macOS computer: apps", () => {
  it("listApps answers name, front and window title as the script printed them", async () => {
    const mac = new FakeMac();
    expect(await mac.computer().listApps()).toEqual(mac.apps);
  });

  it("focusApp is one script run that activates the app and waits in the script for it to come to the front", async () => {
    const mac = new FakeMac();
    await mac.computer().focusApp("Notes");
    expect(mac.jxa()).toEqual([["focusApp"]]);
    expect(mac.apps.find((a) => a.front)?.name).toBe("Notes");
    // The wait is the script's (no timer in the driver): it polls the front app and rejects one that never comes.
    expect(JXA).toMatch(/frontPid\(\) === hit\.processIdentifier/);
    expect(JXA).toContain("did not come to the front");
    await expect(mac.computer().focusApp("  ")).rejects.toThrow(/name is empty/);
  });
});

/** A log that keeps each warning. */
function warnings(): { lines: string[]; warn: (msg: string) => void } {
  const lines: string[] = [];
  return { lines, warn: (msg: string) => void lines.push(msg) };
}

describe("the shared contract over the built plugin (behind its permission gate), both permissions on", () => {
  for (const check of computerContract(async () => {
    const mac = new FakeMac();
    return buildMacosComputer({ platform: "darwin", exec: mac.exec, log: warnings() });
  })) {
    it(check.name, () => check.run());
  }
});

describe("macOS computer: a missing permission never stops startup; each action refuses naming it", () => {
  it("with both permissions it builds, checks them once, opens nothing and logs nothing", async () => {
    const mac = new FakeMac();
    const opened: string[] = [];
    const log = warnings();
    const c = await buildMacosComputer({ platform: "darwin", exec: mac.exec, open: async (u) => void opened.push(u), log });
    expect(c).toBeInstanceOf(GatedComputer);
    await c.click({ x: 1, y: 2 });
    await c.type("hi");
    expect(mac.jxa().filter(([a]) => a === "permissions")).toHaveLength(1);
    expect(opened).toEqual([]);
    expect(log.lines).toEqual([]);
  });

  it("without Accessibility the build still resolves, opens no pane, and logs the permission and its pane", async () => {
    const mac = new FakeMac();
    mac.permissions.accessibility = false;
    const opened: string[] = [];
    const log = warnings();
    await expect(buildMacosComputer({ platform: "darwin", exec: mac.exec, open: async (u) => void opened.push(u), log })).resolves.toBeInstanceOf(GatedComputer);
    expect(opened).toEqual([]);
    expect(mac.calls.filter((c) => c.file === "open")).toEqual([]);
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toMatch(/computer\.run refuses until this is fixed: .*needs Accessibility/);
    expect(log.lines[0]).toContain(ACCESSIBILITY.pane);
    expect(log.lines[0]).not.toContain("was opened");
  });

  it("then each action refuses naming Accessibility, its pane and the app that must hold it, opening the pane once per refusal", async () => {
    const mac = new FakeMac();
    mac.permissions.accessibility = false;
    const opened: string[] = [];
    const c = await buildMacosComputer({ platform: "darwin", exec: mac.exec, open: async (u) => void opened.push(u), starter: "com.apple.Terminal", log: warnings() });
    const err = await c.click({ x: 1, y: 2 }).catch((e: Error) => e.message);
    expect(err).toMatch(/needs Accessibility \(to click and type\)\./);
    expect(err).toContain("System Settings > Privacy & Security > Accessibility");
    expect(err).toMatch(/the app that runs the factory \(here com\.apple\.Terminal\), not for node or osascript/);
    expect(err).toMatch(/System Settings was opened at Accessibility\./);
    expect(err).not.toContain("Screen Recording");
    expect(opened).toEqual([ACCESSIBILITY.url]);
    for (const act of [() => c.screenshot(), () => c.type("x"), () => c.key("return"), () => c.move({ x: 1, y: 1 }), () => c.scroll({ x: 1, y: 1 }, 0, 1), () => c.focusApp("Notes")]) {
      await expect(act()).rejects.toThrow(/needs Accessibility/);
    }
    expect(opened).toHaveLength(7);
    expect(mac.inputs()).toEqual([]);
    expect(mac.calls.some((x) => x.file === "screencapture")).toBe(false);
    // listApps needs no permission: the run loop reads it before each action for the skip list.
    expect(await c.listApps()).toEqual(mac.apps);
  });

  it("with both missing it names both panes and opens the first; the real opener runs `open` with the fixed link", async () => {
    const mac = new FakeMac();
    mac.permissions = { accessibility: false, screenRecording: false };
    const c = await buildMacosComputer({ platform: "darwin", exec: mac.exec, starter: undefined, log: warnings() });
    const err = await c.screenshot().catch((e: Error) => e.message);
    expect(err).toMatch(/needs Accessibility \(to click and type\) and Screen Recording/);
    expect(err).toContain(ACCESSIBILITY.pane);
    expect(err).toContain(SCREEN_RECORDING.pane);
    expect(err).toMatch(/Terminal, iTerm, cmux or the Gongbang desktop app/);
    expect(mac.calls.filter((x) => x.file === "open")).toEqual([{ file: "open", args: [ACCESSIBILITY.url], env: undefined }]);
  });

  it("only Screen Recording missing names it alone; a failed open still refuses, without claiming it opened", async () => {
    const mac = new FakeMac();
    mac.permissions.screenRecording = false;
    const c = await buildMacosComputer({ platform: "darwin", exec: mac.exec, open: () => Promise.reject(new Error("no")), log: warnings() });
    const err = await c.click({ x: 1, y: 1 }).catch((e: Error) => e.message);
    expect(err).toMatch(/needs Screen Recording/);
    expect(err).not.toContain("Accessibility");
    expect(err).not.toContain("was opened");
  });

  it("a permission turned on later lets the next action through, and the gate stops asking", async () => {
    const mac = new FakeMac();
    mac.permissions.accessibility = false;
    const c = await buildMacosComputer({ platform: "darwin", exec: mac.exec, open: async () => {}, log: warnings() });
    await expect(c.key("return")).rejects.toThrow(/Accessibility/);
    mac.permissions.accessibility = true;
    await c.key("return");
    await c.key("tab");
    expect(mac.jxa().filter(([a]) => a === "permissions")).toHaveLength(3);
    expect(mac.inputs().map(([a]) => a)).toEqual(["key", "key"]);
  });

  it("a permission check that fails at startup is logged, not thrown; the action checks again and refuses with why", async () => {
    const mac = new FakeMac();
    const exec: Exec = (file, args, opts) => (args[4] === "permissions" ? Promise.reject(new Error("osascript failed: boom")) : mac.exec(file, args, opts));
    const log = warnings();
    const c = await buildMacosComputer({ platform: "darwin", exec, log });
    expect(log.lines[0]).toMatch(/could not check its macOS permissions; computer\.run checks again: osascript failed: boom/);
    await expect(c.click({ x: 1, y: 1 })).rejects.toThrow(/could not check its macOS permissions: osascript failed: boom/);
    expect(mac.inputs()).toEqual([]);
  });

  it("off macOS it still builds, logs why once, and every action refuses with that reason, running nothing", async () => {
    const mac = new FakeMac();
    const opened: string[] = [];
    const log = warnings();
    const c = await buildMacosComputer({ platform: "linux", exec: mac.exec, open: async (u) => void opened.push(u), log });
    const why = 'the "macos" computer plugin runs only on macOS (this host is linux); computer.run refuses here';
    expect(log.lines).toEqual([why]);
    const actions: Array<() => Promise<unknown>> = [
      () => c.screenshot(), () => c.click({ x: 1, y: 2 }), () => c.type("hi"), () => c.key("cmd+c"),
      () => c.scroll({ x: 1, y: 2 }, 0, 3), () => c.move({ x: 1, y: 2 }), () => c.listApps(), () => c.focusApp("Notes"),
    ];
    for (const run of actions) await expect(run()).rejects.toThrow(why);
    expect(mac.calls).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("is the computer kind's macos plugin, with no default and no secrets", () => {
    expect(descriptor).toMatchObject({ kind: "computer", name: "macos" });
    expect(descriptor.default).toBeUndefined();
    expect(descriptor.secrets).toBeUndefined();
  });
});

describe("macOS computer: startup and computer.run with Accessibility missing", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    driver.exec = refuseRealExec;
    vi.restoreAllMocks();
  });

  /** The descriptor's real build, as compose builds it (createPlugin), on a fake Mac without Accessibility. */
  async function startup(mac: FakeMac): Promise<{ computer: Computer; stderr: string[] }> {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    driver.exec = mac.exec;
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => (stderr.push(String(chunk)), true));
    const computer = (await createPlugin(REGISTRY, "computer", "macos", {} as never)) as Computer;
    return { computer, stderr };
  }

  it("createPlugin resolves (the factory starts), logs the missing permission with its pane, and opens nothing", async () => {
    const mac = new FakeMac();
    mac.permissions.accessibility = false;
    const { computer, stderr } = await startup(mac);
    expect(computer).toBeInstanceOf(GatedComputer);
    expect(stderr.join("")).toMatch(/"level":"warn","component":"computer".*needs Accessibility/);
    expect(stderr.join("")).toContain(ACCESSIBILITY.pane);
    expect(mac.calls.filter((c) => c.file === "open")).toEqual([]);
  });

  it("computer.run plans without opening anything, and a confirmed run stops naming the permission and its pane, opening it once", async () => {
    const mac = new FakeMac();
    mac.permissions.accessibility = false;
    const { computer } = await startup(mac);
    const { store } = await newStore(new FakeClock("2026-12-05T10:00:00.000Z"));
    const deps = { computer, store, scanner: new PatternEgressScanner(async () => []) };
    const actions = [{ kind: "click" as const, x: 10, y: 10 }, { kind: "type" as const, text: "hi" }];

    expect(await runComputer(deps, actions, false)).toMatchObject({ status: "planned" });
    expect(mac.calls.filter((c) => c.file === "open")).toEqual([]);

    const r = await runComputer(deps, actions, true);
    expect(r).toMatchObject({ status: "stopped", observations: [] });
    const reason = (r as { reason: string }).reason;
    expect(reason).toMatch(/^Step 1: click failed: .*needs Accessibility/);
    expect(reason).toContain(ACCESSIBILITY.pane);
    expect(reason).toMatch(/System Settings was opened at Accessibility\./);
    expect(mac.calls.filter((c) => c.file === "open")).toEqual([{ file: "open", args: [ACCESSIBILITY.url], env: undefined }]);
    expect(mac.inputs()).toEqual([]);
    await store.close();
  });
});

describe("macOS computer: startup and computer.run on a host that is not macOS", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
  });

  it("createPlugin resolves on linux (the factory starts), and computer.run stops at step 1 with the refusal", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => (stderr.push(String(chunk)), true));
    const computer = (await createPlugin(REGISTRY, "computer", "macos", {} as never)) as Computer;
    expect(stderr.join("")).toContain("runs only on macOS (this host is linux)");
    const { store } = await newStore(new FakeClock("2026-12-05T10:00:00.000Z"));
    const r = await runComputer({ computer, store, scanner: new PatternEgressScanner(async () => []) }, [{ kind: "screenshot" }], true);
    expect(r).toMatchObject({ status: "stopped", observations: [], reason: 'Step 1: the "macos" computer plugin runs only on macOS (this host is linux); computer.run refuses here.' });
    await store.close();
  });
});

describe("key combo mapping", () => {
  it.each([
    ["enter", 36, 0],
    ["return", 36, 0],
    ["Tab", 48, 0],
    ["escape", 53, 0],
    ["space", 49, 0],
    ["up", 126, 0],
    ["f5", 96, 0],
    ["cmd+s", 1, 0x100000],
    ["ctrl + a", 0, 0x40000],
    ["option+left", 123, 0x80000],
    ["cmd+shift+alt+ctrl+z", 6, 0x100000 | 0x20000 | 0x80000 | 0x40000],
    ["cmd++", 24, 0x100000],
    ["arrowdown", 125, 0],
  ])("%s → keycode %i, flags %i", (combo, keycode, flags) => {
    expect(parseCombo(combo)).toEqual({ keycode, flags });
  });

  it("modifier names map to the CGEventFlags masks", () => {
    expect(MODIFIER_FLAGS).toMatchObject({ shift: 0x20000, ctrl: 0x40000, alt: 0x80000, cmd: 0x100000, fn: 0x800000 });
  });

  it.each([
    ["cmd", /only modifiers/],
    ["k+cmd", /"k" is not a modifier/],
    ["cmd+", /empty part/],
    ["", /empty part/],
  ])("refuses %j", (combo, error) => {
    expect(() => parseCombo(combo)).toThrow(error);
  });
});
