// The chat reads the owner's day (design 08-activity): its call_feature tool runs the declared day.recent over the
// real registry, as src/api/capabilities/chat.ts wires it, and answers the stored activity events, newest first.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { callFeatureTool } from "../src/core/chat-agent-tools.js";
import type { Timestamp } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { newStore } from "./helpers/store.js";

describe("call_feature with day.recent", () => {
  it("answers the stored activity events, newest first, at most the limit", async () => {
    const { store, clock } = await newStore(new FakeClock("2026-12-04T09:00:00.000Z"));
    await store.addActivityEvents([
      { source: "browser", host: "docs.example.com", url: "https://docs.example.com/a", title: "Design notes", at: "2026-12-04T08:00:00.000Z" as Timestamp },
      { source: "browser", host: "news.example.com", url: "https://news.example.com/", title: "Morning news", at: "2026-12-04T08:30:00.000Z" as Timestamp },
      { source: "browser", host: "code.example.com", url: "https://code.example.com/pr/1", title: "Pull request 1", at: "2026-12-04T08:45:00.000Z" as Timestamp },
    ]);
    const d = { store, clock } as unknown as ServerDeps;
    const w = new Withholder(new PatternEgressScanner(async () => []));
    const tool = callFeatureTool((id, input) => callCapability(REGISTRY, d, id, input, w), () => d.clock.now());

    const all = await tool.call({ id: "day.recent", input: {} });
    expect(all.ok).toBe(true);
    const events = (all.ok ? (all.content as { id: string; result: { events: { host: string; title: string }[] } }) : null)!;
    expect(events.id).toBe("day.recent");
    expect(events.result.events.map((e) => e.host)).toEqual(["code.example.com", "news.example.com", "docs.example.com"]);
    expect(events.result.events.map((e) => e.title)).toEqual(["Pull request 1", "Morning news", "Design notes"]);

    const two = await tool.call({ id: "day.recent", input: { limit: 2 } });
    expect(two.ok && (two.content as { result: { events: { host: string }[] } }).result.events.map((e) => e.host)).toEqual(["code.example.com", "news.example.com"]);
    await store.close();
  });
});
