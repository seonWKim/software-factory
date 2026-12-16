import { describe, expect, it } from "vitest";
import { chat } from "../web/src/i18n/en/chat.js";

describe("owner text: stopped chat answer", () => {
  for (const key of ["chat.stoppedNote", "chat.stopped"] as const) {
    it(`${key} has no "session" or "may still" and says to ask again`, () => {
      const text = chat[key];
      expect(text).not.toMatch(/session/i);
      expect(text).not.toMatch(/may still/i);
      expect(text).toContain("Ask again");
    });
  }
});

describe("item history and run footer words", () => {
  it("no timeline.* text names a lease, heartbeat or pid, and the run footer takes no raw worker", async () => {
    const { workHistory } = await import("../web/src/i18n/en/work-history.js");
    const table = workHistory as Record<string, string>;
    const timeline = Object.entries(table).filter(([k]) => k.startsWith("timeline."));
    expect(timeline.map(([k]) => k)).toContain("timeline.lease_expired");
    for (const [key, value] of timeline) expect(value, key).not.toMatch(/lease|heartbeat|pid/i);
    expect(table["transcript.runLine"]).toBeDefined();
    expect(table["transcript.runLine"]).not.toContain("{worker}");
  });
});
