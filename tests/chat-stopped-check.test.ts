// An item stopped after a failed merge check (design 04-chat-agent): the item read the chat gets names the failing test
// and says the conflict counts are past; the reply rules offer buttons, and `factory merge` sentences are stripped.

import { describe, expect, it } from "vitest";
import { registryOf } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import { withoutCommandHints } from "../src/core/chat-reply-words.js";
import { Withholder } from "../src/ui/withhold.js";
import { make, seeded } from "./ui-api-fixtures.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { system } from "./helpers/store.js";

const TEST_NAME = "tests/passport.test.ts > issues a passport";

async function stopped() {
  const { d } = await seeded();
  const item = await make(d.store, 90, "Passport");
  const put = async (patch: Parameters<FactoryStore["transition"]>[0]["patch"], reason: string, detail?: Record<string, string>) => {
    const cur = (await d.store.getWorkItem(item.id))!;
    const r = await d.store.transition({ id: item.id, expected_version: cur.version, patch, actor: system, reason, ...(detail ? { detail } : {}) });
    if (!r.ok) throw new Error(r.reason);
  };
  await put({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending" }, "merge_conflict_pending");
  await put({ blocked_on: "human", blocked_reason: "max_loops" }, "max_loops", {
    entry_id: "e1", command: "npm test", how: "failed", failing_tests: JSON.stringify([TEST_NAME]), output_tail: "x",
  });
  const r = await callCapability(registryOf(d), d, "items.get", { id: item.id }, new Withholder(d.scanner));
  return (r.value as { item: Record<string, unknown> }).item;
}

describe("the item read of an item stopped after a failed merge check", () => {
  it("names the failing test and says the conflict counts are past", async () => {
    const read = (await stopped()) as { conflicts: object; conflicts_note: string; last_failed_check: { command: string; failing_tests: string[] } | null };
    expect(read.last_failed_check).toMatchObject({ command: "npm test", failing_tests: [TEST_NAME] });
    expect(read.conflicts_note).toContain("so far");
  });

  it("holds no failed check for an item that never had one", async () => {
    const { d, items } = await seeded();
    const r = await callCapability(registryOf(d), d, "items.get", { id: items.approve.id }, new Withholder(d.scanner));
    expect((r.value as { item: { last_failed_check: unknown } }).item.last_failed_check).toBeNull();
  });
});

describe("the chat's reply rules", () => {
  it("offer the item's buttons and name no command to type", () => {
    const rules = Array.isArray(CHAT_SYSTEM) ? CHAT_SYSTEM.join("\n") : String(CHAT_SYSTEM);
    expect(rules).toContain("offer the item's buttons through show_cards");
    expect(rules).toContain("last_failed_check");
    expect(rules).toMatch(/past counts/);
  });

  it("strips a sentence that tells the owner to run `factory merge`", () => {
    const out = withoutCommandHints("The merge check failed on the passport test. Run `factory merge` to try again. Nothing else waits.");
    expect(out).not.toContain("factory merge");
    expect(out).toContain("The merge check failed");
    expect(out).toContain("Nothing else waits.");
  });
});
