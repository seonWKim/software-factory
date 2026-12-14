import { describe, expect, it } from "vitest";
import { trailLines } from "../src/cli/handlers/status/lines.js";
import { TIMELINE_WORDS, changeReasonWords } from "../src/cli/handlers/status/reason-words.js";
import { REASON_WORDS, reasonWords } from "../src/shared/reason-words.js";
import { en } from "../web/src/i18n/en.js";

const person = { kind: "user" };
const factory = { kind: "system" };

/** The dashboard's `timeline.<code>` sentences, by code. */
const dashboard = Object.fromEntries(Object.entries(en).filter(([k]) => k.startsWith("timeline.")).map(([k, v]) => [k.slice("timeline.".length), v]));

describe("factory status reason words", () => {
  it("the trail's sentences are the dashboard's timeline sentences, every one", () => {
    expect(TIMELINE_WORDS).toEqual(dashboard);
  });

  it("fills the actor as you for a person and the factory for anything else", () => {
    expect(changeReasonWords("intake", person)).toBe("Created by you");
    expect(changeReasonWords("intake", factory)).toBe("Created by the factory");
    expect(changeReasonWords("spec_approved", person)).toBe("You approved the plan");
    expect(changeReasonWords("departures_approved", person)).toBe("Change of plan approved");
    expect(dashboard.departures_approved).toBe("Change of plan approved");
    expect(changeReasonWords("human_verdict", factory)).toBe("The factory recorded a verdict");
    expect(changeReasonWords("revise_queued", person)).toBe("Feedback queued for the next run");
  });

  it("a code with no sentence reads Changed, and no code reads as itself with spaces", () => {
    expect(changeReasonWords("no_such_reason", person)).toBe("Changed");
    for (const code of [...Object.keys(TIMELINE_WORDS), "no_such_reason", "lease_expired", "revise_queued", "run_ignored", "spec_rejected"]) {
      for (const actor of [person, factory]) {
        const words = changeReasonWords(code, actor);
        expect(words, code).not.toBe(code.replace(/_/g, " "));
        expect(words, code).not.toMatch(/[{}]/);
      }
    }
  });

  it("no trail line and no status-row reason says spec", () => {
    const changes = Object.keys(TIMELINE_WORDS).map((reason, i) => ({ id: `c${i}`, at: "2026-12-05T15:14:06.847Z", actor: i % 2 ? person : factory, reason, changes: {} }));
    for (const line of trailLines(changes, { title: "T", id: "wi_adb576cd1111" })) expect(line).not.toMatch(/spec/i);
    for (const code of Object.keys(REASON_WORDS)) expect(reasonWords(code, { stage: "READY" }), code).not.toMatch(/spec/i);
  });
});
