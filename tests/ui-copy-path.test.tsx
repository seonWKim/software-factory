// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("one copy path", () => {
  it("the views write no clipboard of their own", () => {
    for (const f of ["web/src/views/chat-page.tsx", "web/src/views/chat-parts.tsx", "web/src/views/chat-conversation.ts", "web/src/views/chat-card.tsx", "web/src/components/ui/markdown.tsx"]) {
      const source = readFileSync(f, "utf8");
      expect(source).not.toMatch(/clipboard|copyToClipboard/);
      if (f !== "web/src/views/chat-conversation.ts") expect(source).toContain("CopyIcon");
    }
    expect(readFileSync("web/src/components/ui/copy.tsx", "utf8")).toMatch(/variant="ghost" size="icon"/);
  });
});
