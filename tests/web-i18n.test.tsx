// @vitest-environment jsdom
// @ts-nocheck -- same reason as tests/data-page.test.tsx: tsconfig.test.json has no DOM and no JSX.
import { afterEach, describe, expect, it, vi } from "vitest";
import { en } from "../web/src/i18n/en.js";
import { CATALOGS, formatDecimal, formatInteger, locale, pickLocale, t, withUnit } from "../web/src/i18n/index.js";
import { tokens } from "../web/src/lib/format.js";

const setLanguages = (languages: string[]) => vi.spyOn(navigator, "languages", "get").mockReturnValue(languages);

afterEach(() => vi.restoreAllMocks());

describe("web i18n", () => {
  it("the English catalog is whole, and every other catalog holds only keys the English catalog has", () => {
    expect(Object.keys(CATALOGS.en!).sort()).toEqual(Object.keys(en).sort());
    for (const [tag, catalog] of Object.entries(CATALOGS)) {
      for (const key of Object.keys(catalog)) expect(key in en, `${tag}: ${key}`).toBe(true);
    }
  });

  it("shows English when the browser language has no catalog", () => {
    setLanguages(["fr-FR"]);
    expect(locale()).toBe("en");
    expect(t("update.dismiss")).toBe("Dismiss");
  });

  it("picks the first browser language that has a catalog", () => {
    expect(pickLocale(["fr-FR", "en-US"])).toBe("en");
    expect(pickLocale([])).toBe("en");
  });

  it("falls back to English for a key missing in the active locale", () => {
    (CATALOGS as Record<string, object>).xx = {};
    try {
      setLanguages(["xx"]);
      expect(locale()).toBe("xx");
      expect(t("update.dismiss")).toBe("Dismiss");
    } finally {
      delete (CATALOGS as Record<string, object>).xx;
    }
  });

  it("fills values into a message", () => {
    expect(t("update.noteOne", { rev: "73c8082" })).toBe("Updated to 73c8082: 1 change");
  });

  it("formats numbers for the active locale", () => {
    expect(tokens(38_521_431)).toBe("38.5M");
    expect(tokens(29_285)).toBe("29.3k");
    expect(tokens(12)).toBe("12");
  });

  it("formats numbers and units for the active locale", () => {
    expect(formatInteger(1500)).toBe("1500");
    expect(formatDecimal(2)).toBe("2.0");
    expect(withUnit(12, "s")).toBe("12s");
    expect(withUnit(2, "thousand", true)).toBe("2.0k");
    setLanguages(["de-DE"]);
    expect(formatDecimal(1.5)).toBe("1.5");
  });
});
