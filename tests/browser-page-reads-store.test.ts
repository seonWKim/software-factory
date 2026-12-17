import { describe, expect, it } from "vitest";
import { PAGE_READ_EXPIRED } from "../src/interfaces/factory-store.js";
import { newStore } from "./helpers/store.js";

describe("the page-read store", () => {
  it("keeps one job per request: a second enqueue of the same request id stores nothing", async () => {
    const { store } = await newStore();
    await store.enqueuePageRead("r1", "https://a.example/");
    await store.enqueuePageRead("r1", "https://b.example/");
    expect(await store.getPageRead("r1")).toMatchObject({ id: "r1", url: "https://a.example/", status: "pending", answer: null, reason: null });
    expect(await store.getPageRead("none")).toBeNull();
  });

  it("claims the oldest pending job within the window, once, then the next, then none", async () => {
    const { store, clock } = await newStore();
    await store.enqueuePageRead("r1", "https://a.example/");
    clock.advance(1000);
    await store.enqueuePageRead("r2", "https://b.example/");
    const first = await store.claimPageRead("browser");
    expect(first).toMatchObject({ id: "r1", url: "https://a.example/" });
    expect(await store.getPageRead("r1")).toMatchObject({ status: "claimed", claimed_by: "browser" });
    expect(await store.claimPageRead("browser")).toMatchObject({ id: "r2" });
    expect(await store.claimPageRead("browser")).toBeNull();
  });

  it("fails a job queued more than 30 seconds before a claim, so none stays pending", async () => {
    const { store, clock } = await newStore();
    await store.enqueuePageRead("old", "https://a.example/");
    clock.advance(30_001);
    await store.enqueuePageRead("new", "https://b.example/");
    expect(await store.claimPageRead("browser")).toMatchObject({ id: "new" });
    expect(await store.getPageRead("old")).toMatchObject({ status: "failed", reason: PAGE_READ_EXPIRED });
    clock.advance(31_000);
    expect(await store.claimPageRead("browser")).toBeNull();
  });

  it("answers or fails only a job still claimed by the claiming source, once", async () => {
    const { store } = await newStore();
    for (const id of ["a", "b"]) await store.enqueuePageRead(id, "https://a.example/");
    await store.claimPageRead("s1");
    await store.claimPageRead("s1");
    expect(await store.answerPageRead("a", "s2", "{}")).toBe(false);
    expect(await store.failPageRead("a", "s2", "x")).toBe(false);
    expect(await store.answerPageRead("a", "s1", '{"text":"hi"}')).toBe(true);
    expect(await store.answerPageRead("a", "s1", "{}")).toBe(false);
    expect(await store.failPageRead("a", "s1", "x")).toBe(false);
    expect(await store.getPageRead("a")).toMatchObject({ status: "answered", answer: '{"text":"hi"}', reason: null });
    expect(await store.failPageRead("b", "s1", "boom")).toBe(true);
    expect(await store.failPageRead("b", "s1", "again")).toBe(false);
    expect(await store.getPageRead("b")).toMatchObject({ status: "failed", reason: "boom" });
    await store.enqueuePageRead("c", "https://a.example/");
    expect(await store.answerPageRead("c", "s1", "{}")).toBe(false);
  });
});
