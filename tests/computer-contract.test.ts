import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computerContract } from "../src/computer/computer-contract.js";
import type { Computer } from "../src/interfaces/computer.js";
import { PLUGIN_KINDS, REGISTRY, selectPlugins } from "../src/plugins.js";
import { FakeComputer } from "./helpers/fake-computer.js";

// The Computer port and plugin kind (design 05-computer-use, phase 1 of 2 of local-task-tk_8d565a24): eight methods
// over plain values, a fake that passes the shared contract with no screen, and an optional kind with no default.

const ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(ROOT, "factory.config.json"), "utf8")) as { plugins: Record<string, unknown> };
const METHODS = ["screenshot", "click", "type", "key", "scroll", "move", "listApps", "focusApp"] as const;

describe("the Computer port", () => {
  it("has screenshot, click, type, key, scroll, move, listApps and focusApp", () => {
    // A compile-time check: a Computer has each method; FakeComputer implements the port.
    const c: Computer = new FakeComputer();
    for (const m of METHODS) expect(typeof c[m], m).toBe("function");
    const text = readFileSync(join(ROOT, "src/interfaces/computer.ts"), "utf8");
    for (const m of METHODS) expect(text).toMatch(new RegExp(`\\n  ${m}\\(`));
  });

  it("names no OS type and imports nothing", () => {
    const text = readFileSync(join(ROOT, "src/interfaces/computer.ts"), "utf8");
    expect(text).not.toMatch(/^import /m);
    const code = text.split("\n").filter((l) => !/^\s*(\/\/|\/\*\*|\*)/.test(l)).join("\n");
    expect(code).not.toMatch(/\b(macos|darwin|win32|windows|linux|NS[A-Z]\w+|CG[A-Z]\w+|AX[A-Z]\w+|HWND|X11|Buffer)\b/i);
  });
});

describe("the shared contract over the fake computer, with no screen", () => {
  for (const check of computerContract(async () => new FakeComputer())) {
    it(check.name, () => check.run());
  }

  it("fails a computer that breaks a rule", async () => {
    class TwoInFront extends FakeComputer {
      override async listApps() {
        return this.apps.map((a) => ({ ...a, front: true }));
      }
    }
    const check = computerContract(async () => new TwoInFront()).find((c) => c.name.startsWith("listApps"))!;
    await expect(check.run()).rejects.toThrow(/more than one app is in front/);
  });
});

describe("the computer plugin kind", () => {
  it("is optional with no default, named Computer, selected by plugins.computer", () => {
    expect(PLUGIN_KINDS).toContain("computer");
    expect(REGISTRY.computer).toMatchObject({ interface: "Computer", configKey: "plugins.computer", optional: true, guard: false });
  });

  it("selects no plugin when plugins.computer is left out, or set to none", () => {
    for (const platform of ["darwin", "linux"]) {
      expect(selectPlugins(REGISTRY, { store: { type: "sqlite" } }, { platform }).computer).toBeUndefined();
      expect(selectPlugins(REGISTRY, { store: { type: "sqlite" }, plugins: { ...REAL.plugins, computer: undefined } }, { platform }).computer).toBeUndefined();
      expect(selectPlugins(REGISTRY, { store: { type: "sqlite" }, plugins: { ...REAL.plugins, computer: "none" } }, { platform }).computer).toBeUndefined();
    }
  });

  it("fails startup on a name no plugin has, naming Computer and plugins.computer", () => {
    const raw = { store: { type: "sqlite" }, plugins: { ...REAL.plugins, computer: "no-such-computer" } };
    expect(() => selectPlugins(REGISTRY, raw)).toThrow(/unknown Computer plugin "no-such-computer" at plugins\.computer/);
  });
});
