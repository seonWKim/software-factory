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
