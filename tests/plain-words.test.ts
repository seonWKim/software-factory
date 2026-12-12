// Times and cadences in words (src/shared/plain-words.ts), as the chat repeats them to the owner.

import { describe, expect, it } from "vitest";
import { cadenceWords, whenText } from "../src/shared/plain-words.js";

const now = new Date(2026, 11, 13, 2, 26);
const at = (...a: [number, number, number, number, number]) => new Date(...a).toISOString();

describe("whenText", () => {
  it.each([
    [at(2026, 11, 13, 1, 36), "today 01:36 (50 minutes ago)"],
    [at(2026, 11, 12, 23, 26), "yesterday 23:26 (3 hours ago)"],
    [at(2026, 11, 13, 9, 0), "today 09:00 (in 7 hours)"],
    [at(2026, 11, 5, 2, 26), "5 Dec 02:26 (8 days ago)"],
    [at(2026, 11, 13, 2, 26), "today 02:26 (now)"],
  ])("%s", (iso, words) => expect(whenText(iso, now)).toBe(words));
});

describe("cadenceWords", () => {
  it.each([
    ["interval", "600", "every 10 hours"], ["interval", "60", "every hour"], ["interval", "90", "every 90 minutes"], ["interval", "2880", "every 2 days"],
    ["daily", "09:00", "every day at 09:00"], ["weekly", "mon,fri 09:00", "weekly on Mon, Fri at 09:00"], ["cron", "0 9 * * *", "by the cron rule 0 9 * * *"],
  ] as const)("%s %s", (kind, spec, words) => expect(cadenceWords({ kind, spec })).toBe(words));
});
