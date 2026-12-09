import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computerContract } from "../src/computer/computer-contract.js";
import type { Computer } from "../src/interfaces/computer.js";
import { REGISTRY, selectPlugins } from "../src/plugins.js";
import { FakeComputer } from "./helpers/fake-computer.js";

// The Computer port and plugin kind (design 05-computer-use, phase 1 of 2 of local-task-tk_8d565a24): eight methods
// over plain values, a fake that passes the shared contract with no screen, and an optional kind with no default.

const ROOT = join(import.meta.dirname, "..");
const REAL = JSON.parse(readFileSync(join(ROOT, "factory.config.json"), "utf8")) as { plugins: Record<string, unknown> };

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
