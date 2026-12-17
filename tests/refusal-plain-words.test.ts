import { describe, expect, it } from "vitest";
import { REFUSAL_CODES } from "../src/shared/commands.js";
import { plainRefusal, plainText } from "../web/src/api.js";
import { en } from "../web/src/i18n/en.js";

// Every refusal code has one plain wording on the item page, and none names a command or a field (design 09-dashboard-item-actions).
const KEYS = [...REFUSAL_CODES.map((c) => `refusal.${c}` as const), "refusal.none" as const];
const FIELDS = ["files_to_change", "allowed_paths", "blocked_reason", "blocked_on", "close_reason", "tier"];

describe("plain wording of a refusal code", () => {
  it.each(KEYS)("%s has a plain wording", (key) => {
    const wording = en[key];
    expect(wording).toBeTruthy();
    expect(wording).not.toBe(key);
    expect(wording).not.toContain("`");
    expect(wording).not.toContain("+paths");
    expect(wording).not.toMatch(/(^|\s)\/[a-z]/);
    for (const f of FIELDS) expect(wording).not.toMatch(new RegExp(`\\b${f}\\b`));
  });

  it("says the no-file refusal in the given words", () => {
    expect(plainRefusal("no_files", "`/approve` was not applied: whatever the controller said")).toBe(
      "This plan changes nothing here, so there is nothing to build. Reject it to close it, or revise it to get a different plan.",
    );
  });

  it("returns the wording alone for a code that keeps no detail", () => {
    for (const code of REFUSAL_CODES.filter((c) => c !== "merge" && c !== "not_allowed")) {
      expect(plainRefusal(code, "`/approve` is refused for wi_abcdef12xyz")).toBe(en[`refusal.${code}`]);
    }
  });

  it("keeps the plain detail of a merge and a grant refusal after the wording", () => {
    expect(plainRefusal("merge", "the `head` moved")).toBe(`${en["refusal.merge"]}: the head moved`);
    expect(plainRefusal("not_allowed", "not allowed to merge (approve_merge)")).toBe(`${en["refusal.not_allowed"]}: not allowed to merge (approve_merge)`);
    expect(plainRefusal("merge", null)).toBe(en["refusal.merge"]);
  });

  it("shows refusal.none for a null or unknown code", () => {
    expect(plainRefusal(null, "anything")).toBe(en["refusal.none"]);
    expect(plainRefusal(undefined)).toBe(en["refusal.none"]);
    expect(plainRefusal("from_the_future", "anything")).toBe(en["refusal.none"]);
  });

  it("plainText drops backticks and shortens item IDs", () => {
    expect(plainText("`/x` wi_0123456789abcdef")).toBe("/x 01234567");
  });
});
