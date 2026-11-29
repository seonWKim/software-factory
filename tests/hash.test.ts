// The cyrb53 hash builds stored keys (alarm `repeated_error` pattern keys, the improver's filed-pattern keys), so its
// output must never change. The expected values were taken from the copy in src/core/alarms.ts before it moved.

import { describe, expect, it } from "vitest";
import { cyrb53, sha256Hex } from "../src/core/hash.js";
import { sha256Hex as kernelSha256Hex } from "../src/shared/hash.js";
import { patternKey } from "../src/core/improver.js";

describe("cyrb53", () => {
  it("keeps its pinned 14-character hex output", () => {
    expect(cyrb53("")).toBe("0bdcb81aee8d83");
    expect(cyrb53("hello world")).toBe("0b9417d15d1014");
    expect(cyrb53("agent_failed\nboom")).toBe("04d6866ebb64f1");
  });

  it("is what the improver's pattern key hashes: code and detail on two lines", () => {
    expect(patternKey({ error_code: "agent_failed", detail: "boom" })).toBe("04d6866ebb64f1");
  });
});

describe("sha256Hex", () => {
  it("gives the hex SHA-256 of a string or bytes, cut to len when given", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("hello world")).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
    expect(sha256Hex(Buffer.from("hello world"))).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
    expect(sha256Hex("hello world", 16)).toBe("b94d27b9934d3e08");
  });

  it("hashes a list of parts in order, as one stream", () => {
    expect(sha256Hex(["hello", Buffer.from(" "), "world"])).toBe(sha256Hex("hello world"));
    expect(sha256Hex(["world", "hello"])).not.toBe(sha256Hex(["hello", "world"]));
  });

  it("is re-exported from src/core/hash.ts as the kernel helper", () => {
    expect(sha256Hex).toBe(kernelSha256Hex);
  });
});
