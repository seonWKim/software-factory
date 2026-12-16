// Design 05-browser: browser.backend none (or left out, the default) offers no Browser tool and selects no backend.
import { describe, expect, it } from "vitest";
import { browserConfig } from "../../src/core/config.js";
import { REGISTRY, selectPlugins } from "../../src/plugins.js";
import implementRole from "../../src/worker/roles/implement.role.js";
import { TOOLS } from "../../src/worker/tools/index.js";
import { browserOf, implementTools } from "./tool-helpers.js";

describe("browser.backend none", () => {
  it("offers no Browser tool: the implement role's tools are exactly its other names, in order", () => {
    const without = (implementRole.tools ?? []).filter((n) => n !== "Browser");
    expect(implementTools(null).map((t) => t.name)).toEqual(without);
    expect(browserOf(TOOLS)).toEqual([]);
  });

  it("is the default: left out, an empty block and none all select nothing", () => {
    for (const raw of [{}, { browser: {} }, { browser: { backend: "none" } }]) {
      expect(browserConfig(raw), JSON.stringify(raw)).toEqual({ backend: null, allow: [] });
      expect(selectPlugins(REGISTRY, { store: { type: "sqlite" }, ...raw }).browser).toBeUndefined();
    }
  });

  it("reads a selected backend and its allow list, and refuses an allow list that is not a list", () => {
    expect(browserConfig({ browser: { backend: "headless", allow: ["example.com"] } })).toEqual({ backend: "headless", allow: ["example.com"] });
    expect(() => browserConfig({ browser: { allow: "example.com" } })).toThrow(/browser.allow must be a list/);
  });
});
