import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./lib.js";

// GitHub push protection scans whole files, comments included, and blocks a push holding a provider-shaped key.
// A test canary is therefore built at run time from parts, never written as one literal. No known-violations list.
// The shapes are written so this file holds no literal that matches them.
const SHAPES: Array<{ name: string; pattern: RegExp }> = [
  { name: "Stripe", pattern: /[sr]k_live_[0-9A-Za-z]{10,}/ },
  { name: "AWS", pattern: /AKIA[0-9A-Z]{16}/ },
  { name: "GitHub", pattern: /gh[pousr]_[0-9A-Za-z]{36}/ },
  { name: "Slack", pattern: /xox[abposr]-[0-9A-Za-z-]{10,}/ },
];

function matchShape(text: string): string | undefined {
  return SHAPES.find((s) => s.pattern.test(text))?.name;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? filesUnder(path) : [path];
  });
}

describe("test canaries", () => {
  it("flags a sample canary built from parts, also inside a comment", () => {
    const samples = [
      ["sk", "live", "A".repeat(12)].join("_"),
      ["rk", "live", "A".repeat(12)].join("_"),
      ["AK", "IA" + "A".repeat(16)].join(""),
      ["ghp", "a".repeat(36)].join("_"),
      ["xoxb", "1".repeat(12)].join("-"),
    ];
    for (const s of samples) {
      expect(matchShape(s), s.slice(0, 4)).toBeDefined();
      expect(matchShape(`// note ${s}`)).toBeDefined();
    }
    expect(matchShape("ghp_secret xoxb-value")).toBeUndefined();
  });

  it("no file under tests/ holds a provider-shaped key literal", () => {
    const hits = filesUnder(join(REPO, "tests"))
      .map((f) => ({ f, shape: matchShape(readFileSync(f, "utf8")) }))
      .filter((h) => h.shape)
      .map((h) => `${h.f.slice(REPO.length + 1)} (${h.shape}): build the value at run time from parts`);
    expect(hits).toEqual([]);
  });
});
