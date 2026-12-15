import { describe, expect, it } from "vitest";
import { HttpError } from "../web/src/api/client.js";
import { plainError, plainStatus } from "../web/src/api/item-commands.js";
import { t } from "../web/src/i18n/index.js";

describe("plainStatus", () => {
  it("returns the server's text, cleaned", () => {
    expect(plainStatus(500, "No `x` for wi_0123456789abcdef")).toBe("No x for 01234567");
  });
  it.each([
    [400, "plain.rejected"], [422, "plain.rejected"], [401, "plain.notAllowed"], [403, "plain.notAllowed"],
    [404, "plain.notFound"], [409, "plain.conflict"], [429, "plain.tooMany"], [500, "plain.failed"], [418, "plain.failed"],
  ] as const)("maps %i with no text", (status, key) => {
    expect(plainStatus(status, null)).toBe(t(key));
    expect(plainStatus(status, "")).toBe(t(key));
  });
});

describe("plainError", () => {
  it("uses an HttpError's server text or status", () => {
    expect(plainError(new HttpError("/u", 500, "Bad `y`"))).toBe("Bad y");
    expect(plainError(new HttpError("/u", 404, null))).toBe(t("plain.notFound"));
  });
  it("gives the unreachable sentence for any other error", () => {
    expect(plainError(new Error("Failed to fetch"))).toBe(t("plain.unreachable"));
    expect(plainError("boom")).toBe(t("plain.unreachable"));
  });
});
