// A schedule as one flat YAML block (design 08-schedules-manage; src/core/schedule-yaml.ts): it round-trips the
// stored fields, maps skip_when_busy to missed, and the reader refuses nested values, lists, duplicate and unknown keys.

import { describe, expect, it } from "vitest";
import type { ScheduleFields } from "../src/core/schedule.js";
import { readScheduleYaml, scheduleBlocks, scheduleYaml } from "../src/core/schedule-yaml.js";

const FULL: ScheduleFields = {
  title: "Check: the \"docs\" # page", cadence: "interval", spec: "90", zone: "Asia/Seoul", action: "check-page",
  instruction: "Look for a broken link,\nthen report it.", url: "https://example.com/a?b=1", missed: "skip", token_cap: 5000, run_cap_usd: 1.5, daily_cap_usd: null,
};
const read = (t: string) => readScheduleYaml(t);

describe("scheduleYaml and readScheduleYaml", () => {
  it("round-trips every stored field, one line each", () => {
    const y = scheduleYaml(FULL);
    expect(y.split("\n")).toHaveLength(Object.keys(FULL).length);
    expect(read(y)).toMatchObject({ ok: true, fields: FULL });
  });

  it("quotes a string that would read back as another kind, and writes a plain one bare", () => {
    expect(scheduleYaml({ title: "Tidy", spec: "90", body: "true" }).split("\n")).toEqual(["title: Tidy", 'spec: "90"', 'body: "true"']);
  });

  it("maps skip_when_busy true to missed skip and false to catch_up", () => {
    expect(read("skip_when_busy: true")).toMatchObject({ ok: true, fields: { missed: "skip" } });
    expect(read("skip_when_busy: false")).toMatchObject({ ok: true, fields: { missed: "catch_up" } });
    expect(scheduleYaml({ missed: "catch_up" })).toBe("skip_when_busy: false");
    expect(read("skip_when_busy: yes")).toMatchObject({ ok: false });
  });

  it("reads numbers, null, comments and single quotes", () => {
    expect(read("# note\ntitle: 'it''s'\ntoken_cap: 100\nrun_cap_usd: null")).toMatchObject({
      ok: true, fields: { title: "it's", token_cap: 100, run_cap_usd: null },
    });
  });

  it.each([
    ["a nested value", "title: a\n  zone: b", /nested/],
    ["a list", "title: [a, b]", /lists/],
    ["a list item", "title: a\n- b", /nested values or lists/],
    ["a duplicate key", "title: a\ntitle: b", /given twice/],
    ["an unknown key", "title: a\nowner: me", /unknown key owner/],
    ["a number for text", "title: 5", /is text/],
    ["a text cap", "token_cap: lots", /number/],
    ["an unclosed quote", 'title: "a', /closed/],
    ["a line with no key", "just words", /not a `key: value`/],
    ["no field", "# nothing", /no schedule field/],
  ])("refuses %s", (_name, text, reason) => {
    expect(read(text)).toEqual({ ok: false, reason: expect.stringMatching(reason) });
  });

  it("finds the fenced blocks of a message, else the whole message when it starts with a key", () => {
    expect(scheduleBlocks("hi\n```yaml\ntitle: a\n```\nand\n```js\nlet x\n```")).toEqual(["title: a\n"]);
    expect(scheduleBlocks("title: a\nspec: 9")).toEqual(["title: a\nspec: 9"]);
    expect(scheduleBlocks("please add a schedule")).toEqual([]);
  });
});
