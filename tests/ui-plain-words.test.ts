import { describe, expect, it } from "vitest";
import { ACTOR_WORDS } from "../src/ui/activity-api.js";
import { health } from "../web/src/i18n/en/health.js";
import { settings } from "../web/src/i18n/en/settings.js";

// Health and Settings text names no machinery word (design-system/writing.md). Copy only: wording, no behaviour.
const FORBIDDEN = /\b(claim|reaper|heartbeats?|slot|forge|probe|poll|lease)\b/i;
const text = (o: Record<string, string>, keep: (k: string) => boolean) => Object.entries(o).filter(([k]) => keep(k));

describe("plain words on Health and Settings", () => {
  it("the pause lines and the named Health lines match no machinery word", () => {
    const named = new Set(["health.checkNext", "running.heartbeat", "supervisor.startConsequence", "supervisor.filed"]);
    const lines = text(health, (k) => k.startsWith("pause.") || named.has(k));
    expect(lines.length).toBeGreaterThan(named.size);
    for (const [key, value] of lines) expect(value, key).not.toMatch(FORBIDDEN);
    expect(settings["settings.noticesIntro"]).not.toMatch(FORBIDDEN);
  });

  it("the activity actor words match no machinery word", () => {
    for (const [kind, w] of Object.entries(ACTOR_WORDS)) {
      for (const v of [w.name, w.about, w.idle]) expect(v, kind).not.toMatch(FORBIDDEN);
    }
  });

  it("the given wording is used", () => {
    expect(health["pause.title"]).toBe("Agents stopped");
    expect(ACTOR_WORDS.lease_expiry.name).toBe("Stalled runs");
    expect(ACTOR_WORDS.lease_expiry.about).toBe("Restarts runs that stopped responding");
    expect(ACTOR_WORDS.schedule_run.idle).toBe("Waiting for the next scheduled time");
    expect(settings["settings.noticesIntro"]).toBe("The macOS app shows a notice when an item starts waiting on you. Changes apply within a minute.");
  });
});
