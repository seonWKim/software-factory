import { afterEach, describe, expect, it, vi } from "vitest";
import pluginsCommand from "../src/cli/handlers/plugins/plugins.command.js";
import { parseToml } from "../src/import/toml.js";
// `factory plugins import` (design 11-plugin-import): scans the user-level Claude Code and Codex configs in a
// temporary HOME, stores MCP servers as pending pack entries with env key names only, and skill references.
import { SENTINEL } from "./helpers/import-plugins-home.js";

describe("plugins import: the TOML reader", () => {
  it("reads tables, dotted keys, inline tables, arrays, strings and numbers", () => {
    expect(parseToml(`a = 1\nb.c = "x\\ty"\n[t."q k"]\nlist = [1, 2,\n 3]\ninline = { k = 'v', n = true }\n[[arr]]\nx = 1\n[[arr]]\nx = 2\ns = """multi\nline"""\n`)).toEqual({
      a: 1, b: { c: "x\ty" }, t: { "q k": { list: [1, 2, 3], inline: { k: "v", n: true } } }, arr: [{ x: 1 }, { x: 2, s: "multi\nline" }],
    });
  });

  it("throws naming the line only, never the text", () => {
    expect(() => parseToml(`ok = 1\nbad = "${SENTINEL}\n`)).toThrow(/line 2/);
    try {
      parseToml(`ok = 1\nbad ${SENTINEL}\n`);
    } catch (err) {
      expect(String(err)).not.toContain(SENTINEL);
    }
    expect(() => parseToml(`a = 1\na = 2\n`)).toThrow(/line 2/);
  });
});afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
