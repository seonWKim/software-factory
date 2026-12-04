// The chrome activity source (design 08-activity, docs/plugins/activity-source.md): selectable as
// plugins.activity_source; the browser extension posts its events to activity.ingest itself, so start and stop post
// nothing and run no timers.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ChromeActivitySource } from "../src/activity/chrome-source.js";
import { REGISTRY, createPlugin } from "../src/plugins.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("chrome activity source", () => {
  it("is registered as an ActivitySource plugin named chrome", () => {
    expect(Object.keys(REGISTRY.activity_source.plugins)).toContain("chrome");
    expect(REGISTRY.activity_source.secrets.chrome).toEqual([]);
  });

  it("builds a source named chrome from the registry", async () => {
    const x = await createPlugin(REGISTRY, "activity_source", "chrome", {} as never);
    expect(x).toBeInstanceOf(ChromeActivitySource);
    expect(x.name).toBe("chrome");
  });

  it("start and stop post nothing and run no timers", async () => {
    vi.useFakeTimers();
    const post = vi.fn(async () => ({ stored: 0, skipped: 0 }));
    const source = new ChromeActivitySource();
    await source.start(post);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await source.stop();
    expect(post).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
