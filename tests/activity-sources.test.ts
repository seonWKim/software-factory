import { describe, expect, it } from "vitest";
import type { ActivityPost, ActivitySource, PostedActivityEvent } from "../src/activity/activity-source.js";
import { activityPost, hostAllowed } from "../src/activity/record.js";
import { ACTIVITY_DEFAULTS } from "../src/activity/config.js";
import { selectedActivitySource } from "../src/activity/selected-source.js";
import type { UiDeps } from "../src/ui/deps.js";
import { PLUGIN_KINDS, REGISTRY, createPlugin, withPlugin } from "../src/plugins.js";
import { newStore } from "./helpers/store.js";

// The ActivitySource plugin kind (design 08-activity, phase 1 of 2 of local-task-tk_eae21a62): a source is given a post
// function at start and posts the events it saw through it; the post drops each event whose host is on the skip list,
// or outside a non-empty allow list, and stores the rest through the FactoryStore.

/** A source that posts what a test hands it: no outside service. */
class FakeActivitySource implements ActivitySource {
  readonly name = "fake";
  private post: ActivityPost | null = null;
  async start(post: ActivityPost): Promise<void> {
    this.post = post;
  }
  async stop(): Promise<void> {
    this.post = null;
  }
  emit(events: readonly PostedActivityEvent[]) {
    if (!this.post) throw new Error("not started");
    return this.post(events);
  }
}

const seen = (host: string, at: string): PostedActivityEvent => ({ host, url: `https://${host}/`, title: host, at });

describe("the ActivitySource plugin kind", () => {
  it("is registered as an optional kind named ActivitySource, selected by plugins.activity_source", () => {
    expect(PLUGIN_KINDS).toContain("activity_source");
    expect(REGISTRY.activity_source).toMatchObject({ interface: "ActivitySource", configKey: "plugins.activity_source", optional: true, guard: false });
  });

  it("a fake source built through the registry posts events that are stored in activity_events", async () => {
    const { store, clock } = await newStore();
    const registry = withPlugin(REGISTRY, "activity_source", "fake", () => new FakeActivitySource());
    const source = (await createPlugin(registry, "activity_source", "fake", { clock } as never)) as FakeActivitySource;
    await source.start(activityPost(store, source.name, ACTIVITY_DEFAULTS));
    const at = clock.now().toISOString();
    expect(await source.emit([seen("example.com", at)])).toEqual({ stored: 1, skipped: 0 });
    expect(await store.listActivityEvents(10)).toEqual([expect.objectContaining({ source: "fake", host: "example.com", url: "https://example.com/", title: "example.com", at })]);
    await source.stop();
    expect(() => source.emit([seen("example.com", at)])).toThrow(/not started/);
  });

  it("refuses an event with no host or a time that is not one", async () => {
    const { store } = await newStore();
    const post = activityPost(store, "fake", ACTIVITY_DEFAULTS);
    expect(await post([{ host: "", at: "2026-12-04T10:00:00.000Z" }, { host: "a.com", at: "yesterday" }])).toEqual({ stored: 0, skipped: 2 });
    expect(await store.listActivityEvents(10)).toEqual([]);
  });
});

describe("the skip list and the allow list", () => {
  const at = "2026-12-04T10:00:00.000Z";

  it("does not store an event for a host on the skip list, or a subdomain of one", async () => {
    const { store } = await newStore();
    const post = activityPost(store, "fake", { ...ACTIVITY_DEFAULTS, skip_hosts: ["bank.com"] });
    expect(await post([seen("bank.com", at), seen("www.Bank.com", at), seen("news.com", at)])).toEqual({ stored: 1, skipped: 2 });
    expect((await store.listActivityEvents(10)).map((e) => e.host)).toEqual(["news.com"]);
  });

  it("with a non-empty allow list, stores only its hosts; the skip list still wins", async () => {
    const { store } = await newStore();
    const post = activityPost(store, "fake", { ...ACTIVITY_DEFAULTS, allow_hosts: ["docs.dev", "mail.dev"], skip_hosts: ["mail.dev"] });
    expect(await post([seen("docs.dev", at), seen("api.docs.dev", at), seen("mail.dev", at), seen("other.com", at)])).toEqual({ stored: 2, skipped: 2 });
    expect((await store.listActivityEvents(10)).map((e) => e.host).sort()).toEqual(["api.docs.dev", "docs.dev"]);
  });

  it("an empty allow list allows every host not skipped", () => {
    expect(hostAllowed("any.where", { skip_hosts: [], allow_hosts: [] })).toBe(true);
    expect(hostAllowed("any.where", { skip_hosts: ["where"], allow_hosts: [] })).toBe(false);
    expect(hostAllowed("notbank.com", { skip_hosts: ["bank.com"], allow_hosts: [] })).toBe(true);
  });
});

describe("the on source: one resolver (design 08-activity)", () => {
  const on = (store: Awaited<ReturnType<typeof newStore>>["store"], entries: Record<string, string>) =>
    store.setSettingOverride({ key: "integrations", project: "", value: JSON.stringify(entries), actor: "local:owner" });

  it("is the integrations entry's activity_source, else the configured name, else null", async () => {
    const { store } = await newStore();
    const d = { store } as unknown as UiDeps;
    expect(await selectedActivitySource(d, null)).toBeNull();
    expect(await selectedActivitySource(d, "chrome")).toBe("chrome");
    await on(store, { activity_source: "fake" });
    expect(await selectedActivitySource(d, "chrome")).toBe("fake");
    expect(await selectedActivitySource(d, null)).toBe("fake");
  });

  it("reads the setting on each call, so a change applies with no restart", async () => {
    const { store } = await newStore();
    const d = { store } as unknown as UiDeps;
    await on(store, { activity_source: "fake" });
    expect(await selectedActivitySource(d, null)).toBe("fake");
    await on(store, {});
    expect(await selectedActivitySource(d, "chrome")).toBe("chrome");
  });
});
