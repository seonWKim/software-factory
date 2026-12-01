// The rules setup link (design 09-dashboard-rules): one fixed URL to the factory's guide, whatever the project or issue plugin.
import { describe, expect, it } from "vitest";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import type { PauseDeps } from "../src/ui/pause-api.js";
import { RULES_SETUP_URL, readRules } from "../src/ui/rules-api.js";
import { newStore } from "./helpers/store.js";

const GUIDE = "https://github.com/seonWKim/software-factory/blob/main/docs/plugins/tacit-ledger.md";

async function setupUrlFor(issues: "local" | "github"): Promise<unknown> {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const d = {
    store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000,
    plugins: { issues },
    settings: { repo: { owner: "me", name: "my-app" } },
  } as unknown as PauseDeps;
  return ((await readRules(d)).value as { setup_url: unknown }).setup_url;
}

describe("rules setup_url", () => {
  it.each(["local", "github"] as const)("is the factory guide with the %s issue plugin and never the configured repo me/my-app", async (issues) => {
    const url = await setupUrlFor(issues);
    expect(url).toBe(GUIDE);
    expect(url).toBe(RULES_SETUP_URL);
    expect(String(url)).not.toContain("me/my-app");
  });
});
