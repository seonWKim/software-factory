import { describe, expect, it } from "vitest";
import { parseQuickAdd, parseQuickEdit } from "../src/core/quick-add.js";
import { localDate, nextDueDate } from "../src/core/tasks.js";

// The quick-add parser (design 02-tasks, issue #606): one test per accepted form and per refusal.

const ok = (words: string) => {
  const r = parseQuickAdd(words);
  if (!r.ok) throw new Error(r.reason);
  return r.task;
};
const refused = (words: string) => {
  const r = parseQuickAdd(words);
  if (r.ok) throw new Error(`accepted: ${JSON.stringify(r.task)}`);
  return r.reason;
};

describe("parseQuickAdd accepts", () => {
  it("plain words: the title, every field unset", () => {
    expect(ok("  buy   milk ")).toEqual({ title: "buy milk", list: null, priority: null, due: null, due_time: null, duration_minutes: null, recurrence: null });
  });

  it("today", () => {
    expect(ok("call mum today")).toMatchObject({ title: "call mum", due: { days_from_today: 0 } });
  });

  it("tomorrow", () => {
    expect(ok("Tomorrow call mum")).toMatchObject({ title: "call mum", due: { days_from_today: 1 } });
  });

  it("YYYY-MM-DD", () => {
    expect(ok("pay rent 2028-02-29")).toMatchObject({ title: "pay rent", due: { date: "2028-02-29" } });
  });

  it("HH:MM, alone due today", () => {
    expect(ok("standup 9:05")).toMatchObject({ title: "standup", due: { days_from_today: 0 }, due_time: "09:05" });
    expect(ok("standup tomorrow 23:59")).toMatchObject({ due: { days_from_today: 1 }, due_time: "23:59" });
  });

  it("!1 to !3", () => {
    expect(ok("a !1").priority).toBe(1);
    expect(ok("a !2").priority).toBe(2);
    expect(ok("!3 a").priority).toBe(3);
  });

  it("#label", () => {
    expect(ok("fix bike #home")).toMatchObject({ title: "fix bike", list: "home" });
  });

  it("every day", () => {
    expect(ok("water plants today every day")).toMatchObject({ title: "water plants", recurrence: "day", due: { days_from_today: 0 } });
  });

  it("every week", () => {
    expect(ok("review budget 2026-11-13 Every Week")).toMatchObject({ title: "review budget", recurrence: "week", due: { date: "2026-11-13" } });
  });

  it("every month", () => {
    expect(ok("pay rent 2026-01-31 !1 #home 08:00 every month")).toEqual({
      title: "pay rent", list: "home", priority: 1, due: { date: "2026-01-31" }, due_time: "08:00", duration_minutes: null, recurrence: "month",
    });
  });
});

describe("parseQuickAdd reads a typed time and a duration (design 02-tasks, schedule a task)", () => {
  it("3pm, 3:30pm and at 3pm are a due time of 15:00 or 15:30, alone due today", () => {
    expect(ok("pay rent 3pm")).toMatchObject({ title: "pay rent", due: { days_from_today: 0 }, due_time: "15:00" });
    expect(ok("call the bank 3pm")).toMatchObject({ title: "call the bank", due: { days_from_today: 0 }, due_time: "15:00" });
    expect(ok("call the bank 3:30pm")).toMatchObject({ title: "call the bank", due_time: "15:30" });
    expect(ok("call the bank at 3pm")).toMatchObject({ title: "call the bank", due_time: "15:00" });
    expect(ok("call the bank tomorrow at 3:30PM")).toMatchObject({ title: "call the bank", due: { days_from_today: 1 }, due_time: "15:30" });
    expect(ok("standup at 9:05")).toMatchObject({ title: "standup", due_time: "09:05" });
  });

  it("12am is midnight and 12pm is noon", () => {
    expect(ok("a 12am").due_time).toBe("00:00");
    expect(ok("a 12pm").due_time).toBe("12:00");
    expect(ok("a 12:15am").due_time).toBe("00:15");
  });

  it("at is consumed only before a time: anywhere else it stays in the title", () => {
    expect(ok("meet at home")).toMatchObject({ title: "meet at home", due_time: null });
    expect(ok("look at")).toMatchObject({ title: "look at", due_time: null });
    expect(ok("meet at home at 3pm")).toMatchObject({ title: "meet at home", due_time: "15:00" });
  });

  it("a duration: 45m, 1h, 1h30m; none given is null (planned as 30 minutes)", () => {
    expect(ok("gym 6pm 1h")).toMatchObject({ title: "gym", due_time: "18:00", duration_minutes: 60 });
    expect(ok("gym 45m")).toMatchObject({ duration_minutes: 45, due_time: null, due: null });
    expect(ok("gym 1h30m").duration_minutes).toBe(90);
    expect(ok("gym 6pm").duration_minutes).toBeNull();
  });
});

describe("parseQuickAdd rejects, with a reason", () => {
  it("13pm, 12:61pm, 0am and at 13pm: no time", () => {
    expect(refused("call 13pm")).toContain("not a time: 13pm");
    expect(refused("call 12:61pm")).toContain("not a time: 12:61pm");
    expect(refused("call 0am")).toContain("not a time: 0am");
    expect(refused("call at 13pm")).toContain("not a time: 13pm");
  });

  it("a duration of 0 or over a day, and a second time or duration", () => {
    expect(refused("gym 0m")).toContain("a duration must be 1 to 1440 minutes");
    expect(refused("gym 25h")).toContain("not 25h");
    expect(refused("a 3pm at 4pm")).toContain("repeated field: due time");
    expect(refused("a 15:00 3pm")).toContain("repeated field: due time");
    expect(refused("a 1h 30m")).toContain("repeated field: duration");
  });

  it("a date that is no date, such as 2026-13-01", () => {
    expect(refused("pay 2026-13-01")).toContain("not a date: 2026-13-01");
    expect(refused("pay 2026-02-30")).toContain("not a date");
  });

  it("a time that is no time, such as 25:00", () => {
    expect(refused("call 25:00")).toContain("not a time: 25:00");
    expect(refused("call 10:60")).toContain("not a time");
  });

  it("priority !0 or !4", () => {
    expect(refused("a !0")).toContain("!1, !2 or !3");
    expect(refused("a !4")).toContain("!1, !2 or !3");
  });

  it("a repeated field", () => {
    expect(refused("a today tomorrow")).toContain("repeated field: due date");
    expect(refused("a 2026-01-01 today")).toContain("repeated field: due date");
    expect(refused("a 09:00 10:00")).toContain("repeated field: due time");
    expect(refused("a !1 !2")).toContain("repeated field: priority");
    expect(refused("a #home #work")).toContain("repeated field: list");
  });

  it("a recurrence with no due date", () => {
    expect(refused("water plants every day")).toContain("every day needs a due date");
  });

  it("an empty title", () => {
    expect(refused("")).toContain("the title is empty");
    expect(refused("today !1 #home every week")).toContain("the title is empty");
  });
});

describe("every: a repeat only when every day, every week or every month ends the text", () => {
  it("keeps any other every … in the title, with no error", () => {
    expect(ok("Design rules checked on every UI review")).toEqual({
      title: "Design rules checked on every UI review", list: null, priority: null, due: null, due_time: null, duration_minutes: null, recurrence: null,
    });
    expect(ok("water every fortnight today")).toMatchObject({ title: "water every fortnight", recurrence: null, due: { days_from_today: 0 } });
    expect(ok("water today every")).toMatchObject({ title: "water every", recurrence: null });
    expect(ok("call mum every monday")).toMatchObject({ title: "call mum every monday", recurrence: null });
  });

  it("every day, week or month not at the end is title words: only the last pair is the repeat", () => {
    expect(ok("water plants every day today")).toMatchObject({ title: "water plants every day", recurrence: null, due: { days_from_today: 0 } });
    expect(ok("every week review today")).toMatchObject({ title: "every week review", recurrence: null });
    expect(ok("a every day today every week")).toMatchObject({ title: "a every day", recurrence: "week" });
  });

  it("the unknown recurrence error no longer fires for every inside a title", () => {
    for (const words of ["Design rules checked on every UI review", "every fortnight call mum", "check every ui today"]) {
      const r = parseQuickAdd(words);
      expect(r.ok, words).toBe(true);
    }
    expect(parseQuickEdit("on every UI review")).toEqual({ ok: true, edit: { title: "on every UI review" }, unread: ["every UI"] });
    expect(parseQuickEdit("every week")).toEqual({ ok: true, edit: { recurrence: "week" }, unread: [] });
  });
});

describe("unread words: what stays in the title without being read (the quick-add preview)", () => {
  const unread = (words: string) => {
    const r = parseQuickAdd(words);
    if (!r.ok) throw new Error(r.reason);
    return { title: r.task.title, recurrence: r.task.recurrence, unread: r.unread };
  };

  it("every week as the last two words is the repeat, with nothing unread", () => {
    expect(unread("review PRs tomorrow every week")).toEqual({ title: "review PRs", recurrence: "week", unread: [] });
  });

  it("every week anywhere else stays in the title and is reported unread, with no repeat", () => {
    const r = parseQuickAdd("review PRs every week +backend tomorrow 09:00");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.task).toMatchObject({ title: "review PRs every week", recurrence: null, projects: ["backend"], due: { days_from_today: 1 }, due_time: "09:00" });
    expect(r.unread).toEqual(["every week"]);
  });

  it("any other every … is reported with its next word; a lone every alone", () => {
    expect(unread("Design rules checked on every UI review").unread).toEqual(["every UI"]);
    expect(unread("call mum every monday")).toEqual({ title: "call mum every monday", recurrence: null, unread: ["every monday"] });
    expect(unread("water today every").unread).toEqual(["every"]);
    expect(unread("water every 3pm").unread).toEqual(["every"]);
    expect(unread("a every day today every week")).toEqual({ title: "a every day", recurrence: "week", unread: ["every day"] });
  });

  it("plain title words and read tokens are not reported", () => {
    expect(unread("pay rent tomorrow 09:30 !1 #home +bills 45m").unread).toEqual([]);
  });
});

describe("+slug: a task project (design 02-tasks, task projects)", () => {
  it("each +slug is a project slug, projectSlug of the word after +, in the order given and once each", () => {
    expect(ok("fix tap +Home-Repairs +work +home-repairs")).toMatchObject({ title: "fix tap", projects: ["home-repairs", "work"] });
    expect(ok("fix tap !1 +HOME #chores")).toMatchObject({ title: "fix tap", priority: 1, list: "chores", projects: ["home"] });
  });

  it("no +slug leaves projects out", () => {
    expect(ok("fix tap")).not.toHaveProperty("projects");
  });

  it("a + with no slug after it is refused", () => {
    expect(refused("fix tap +")).toBe("a project needs a name after +, e.g. +home, not +");
    expect(refused("fix tap +!!")).toContain("a project needs a name after +");
  });

  it("task edit reads +slug the same way, and +slug alone is an edit", () => {
    expect(parseQuickEdit("+Home")).toEqual({ ok: true, edit: { projects: ["home"] }, unread: [] });
    expect(parseQuickEdit("new title +work !2")).toEqual({ ok: true, edit: { title: "new title", priority: 2, projects: ["work"] }, unread: [] });
    expect(parseQuickEdit("+")).toMatchObject({ ok: false, reason: expect.stringContaining("a project needs a name after +") });
  });
});

describe("#label: any script's letters and digits (design 02-tasks)", () => {
  it("a Hangul #tag is the list and leaves the title; words with no token stay in it", () => {
    expect(ok("월세 내기 금요일 p1 #집")).toEqual({
      title: "월세 내기 금요일 p1", list: "집", priority: null, due: null, due_time: null, duration_minutes: null, recurrence: null,
    });
  });

  it("letters and digits of other scripts, with dash and underscore, are a #label as #home is", () => {
    expect(ok("fix bike #home")).toMatchObject({ title: "fix bike", list: "home" });
    expect(ok("rent friday p1 #home")).toMatchObject({ title: "rent friday p1", list: "home" });
    expect(ok("call #café-2_x")).toMatchObject({ title: "call", list: "café-2_x" });
    expect(ok("buy tea #買い物 !2 tomorrow")).toMatchObject({ title: "buy tea", list: "買い物", priority: 2, due: { days_from_today: 1 } });
    expect(ok("pay #집2")).toMatchObject({ title: "pay", list: "집2" });
  });

  it("a # with nothing readable after it, or with other punctuation, stays in the title", () => {
    expect(ok("a # b")).toMatchObject({ title: "a # b", list: null });
    expect(ok("a #집! b")).toMatchObject({ title: "a #집! b", list: null });
    expect(ok("a #home.x b")).toMatchObject({ title: "a #home.x b", list: null });
    expect(ok("a #🏠 b")).toMatchObject({ title: "a #🏠 b", list: null });
  });

  it("a second #label is refused, Hangul or not", () => {
    expect(refused("a #집 #home")).toContain("repeated field: list");
  });

  it("task edit reads a Hangul #tag the same way, naming only the list", () => {
    expect(parseQuickEdit("#집")).toEqual({ ok: true, edit: { list: "집" }, unread: [] });
    expect(parseQuickEdit("월세 내기 #집")).toEqual({ ok: true, edit: { title: "월세 내기", list: "집" }, unread: [] });
  });
});

describe("task dates", () => {
  it("localDate is the calendar date of the given time, never the system clock's", () => {
    expect(localDate(new Date(2020, 1, 28, 12))).toBe("2020-02-28");
    expect(localDate(new Date(2020, 1, 28, 12), 1)).toBe("2020-02-29");
    expect(localDate(new Date(2020, 11, 31, 12), 1)).toBe("2021-01-01");
  });

  it("nextDueDate: a day, a week, or a month later on the same day, the month's last day when shorter", () => {
    expect(nextDueDate("2026-12-31", "day")).toBe("2027-01-01");
    expect(nextDueDate("2026-02-25", "week")).toBe("2026-03-04");
    expect(nextDueDate("2026-01-15", "month")).toBe("2026-02-15");
    expect(nextDueDate("2026-01-31", "month")).toBe("2026-02-28");
    expect(nextDueDate("2026-12-31", "month")).toBe("2027-01-31");
  });
});

describe("day words the parser does not read", () => {
  const read = (words: string) => {
    const r = parseQuickAdd(words);
    if (!r.ok) throw new Error(r.reason);
    return r;
  };
  it.each([["friday", "Call the accountant friday"], ["fri", "Call accountant fri"], ["next monday", "Call accountant next monday"], ["dec 18", "Call accountant dec 18"]])(
    "reports %s unread and keeps it in the title, with no date",
    (word, words) => {
      const r = read(words);
      expect(r.unread).toEqual([word]);
      expect(r.task.title).toBe(words);
      expect(r.task.due).toBeNull();
    },
  );
  it("stores a time with an unread day word with no date and no time, its words in the title", () => {
    const r = read("Call the accountant friday 3pm !2 #admin");
    expect(r.unread).toEqual(["friday"]);
    expect(r.task).toMatchObject({ title: "Call the accountant friday 3pm", due: null, due_time: null, priority: 2, list: "admin" });
    expect(read("Call accountant fri at 3pm").task).toMatchObject({ title: "Call accountant fri at 3pm", due: null, due_time: null });
  });
  it("still gives a bare time today's date when no day word is unread", () => {
    expect(read("call 3pm").task).toMatchObject({ title: "call", due: { days_from_today: 0 }, due_time: "15:00" });
  });
});

describe("parseQuickEdit with an unread day word", () => {
  it("refuses a day word that would set a time or be the whole title, naming it", () => {
    for (const [words, unread] of [["friday 3pm", "friday"], ["fri 3pm", "fri"], ["next monday 3pm", "next monday"], ["dec 18 3pm", "dec 18"], ["friday", "friday"]] as const) {
      expect(parseQuickEdit(words)).toEqual({ ok: false, reason: `Not understood: ${unread}; nothing was changed` });
    }
  });
  it("keeps the words in the title and returns them unread otherwise; a bare time is unchanged", () => {
    expect(parseQuickEdit("Call mum friday")).toEqual({ ok: true, edit: { title: "Call mum friday" }, unread: ["friday"] });
    expect(parseQuickEdit("3pm")).toMatchObject({ ok: true, edit: { due_time: "15:00" }, unread: [] });
  });
});
