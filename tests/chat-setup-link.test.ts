import { describe, expect, it } from "vitest";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";

// The rule's sentence: from its opening to the end of the sentence that closes it.
const rule = () => CHAT_SYSTEM.slice(CHAT_SYSTEM.indexOf('When the owner says "set up Gongbang"'));

describe("chat's setup entry (design 04-chat-agent)", () => {
  it("answers both phrases with a link to the import dialog and calls no write tool for it", () => {
    expect(CHAT_SYSTEM).toContain('"set up Gongbang"');
    const r = rule().split(/\.(?= [A-Z]|$)/).slice(0, 3).join(".");
    expect(r).toContain('"import my Claude Code setup"');
    expect(r).toMatch(/\]\(\/app\/settings\?import=setup\)/);
    expect(r).toMatch(/Call no write tool/);
  });

  it("keeps a named import on plugins_import and names no setup tool", () => {
    expect(CHAT_SYSTEM).toContain("call plugins_import with dry_run true first");
    expect(CHAT_SYSTEM).not.toMatch(/\bsetup_(step|run|state)\b/);
  });
});
