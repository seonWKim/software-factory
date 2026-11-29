import { afterEach, describe, expect, it, vi } from "vitest";
import { readStoredChoice, writeStoredChoice } from "../web/src/lib/stored-choice.js";

// A page toggle remembered in local storage (web/src/lib/stored-choice.ts): the stored value comes back only when it is
// still one of the toggle's choices, so a renamed or removed choice, or a hand-edited value, opens on the default.

const CHOICES = ["week", "month"] as const;

function stubStorage(seed: Record<string, string> = {}): Map<string, string> {
  const m = new Map(Object.entries(seed));
  vi.stubGlobal("localStorage", { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) });
  return m;
}

afterEach(() => vi.unstubAllGlobals());

describe("stored choice", () => {
  it("reads back a stored value that is one of the choices", () => {
    stubStorage({ "sf.test.view": "month" });
    expect(readStoredChoice("sf.test.view", CHOICES, "week")).toBe("month");
  });

  it("a stored value outside the choices, or none, reads as the fallback", () => {
    stubStorage({ "sf.test.view": "day", "sf.test.empty": "" });
    expect(readStoredChoice("sf.test.view", CHOICES, "week")).toBe("week");
    expect(readStoredChoice("sf.test.empty", CHOICES, "week")).toBe("week");
    expect(readStoredChoice("sf.test.missing", CHOICES, "week")).toBe("week");
  });

  it("a write is read back; storage that throws (WebKit private mode) reads as the fallback and a write is dropped", () => {
    const m = stubStorage();
    writeStoredChoice("sf.test.view", "month");
    expect(m.get("sf.test.view")).toBe("month");
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("SecurityError"); }, setItem: () => { throw new Error("QuotaExceededError"); } });
    expect(readStoredChoice("sf.test.view", CHOICES, "week")).toBe("week");
    expect(() => writeStoredChoice("sf.test.view", "month")).not.toThrow();
  });
});
