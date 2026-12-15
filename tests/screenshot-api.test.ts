import { describe, expect, it } from "vitest";
import type { NewRun } from "../src/interfaces/factory-store.js";
import type { Run, RunOutcome } from "../src/shared/types.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { HealthMonitor } from "../src/ui/health.js";
import { SCREENSHOT_PATH } from "../src/ui/item-screenshots.js";
import type { UiDeps } from "../src/ui/server.js";
import { screenshotKey } from "../src/shared/screenshots.js";
import { config, prompts, silent } from "./helpers/fakes/config.js";
import { MemoryStorage } from "./helpers/fakes/runner.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { newStore } from "./helpers/store.js";
import { PNG } from "./helpers/screenshot-fakes.js";
import { SECRET, get, json, make } from "./ui-api-fixtures.js";

// Screenshots of changed pages before merge (design 04-screenshots): the item API serves the captures and the review.

describe("the item API", () => {
  async function seeded() {
    const { store, clock } = await newStore();
    const storage = new MemoryStorage();
    const d: UiDeps = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock), storage };
    const it1 = await make(store, 1, "A UI change");
    /** One run of `kind`, finished with the outcome `outcome` builds from its id. */
    const finish = async (kind: Run["kind"], key: string, input: NonNullable<NewRun["input"]> | null, outcome: (r: Run) => RunOutcome) => {
      const { run } = await store.enqueueRun({ work_item_id: it1.id, kind, idempotency_key: key, input });
      const r = (await claimRequested(store, clock, run, "w9"))!;
      await store.completeRun(r.id, r.lease!.token, outcome(r));
      clock.advance(1_000);
      return r;
    };
    /** A screenshot run that stored `items` at 390px in `theme`, with `reason`. */
    const shot = (n: number, theme: "light" | "dark", reason: string | null = null) => finish("screenshot", `s${n}`, null, (r) => ({
      status: "succeeded", summary: "", data: { captures: [{ page: "items", width: 390, theme, key: screenshotKey(it1.id, r.id, "items", 390, theme) }], reason },
    }));
    return { store, storage, d, it1, finish, shot };
  }
  const itemPath = (id: string) => `/api/v1/items/${encodeURIComponent(id)}`;

  it("returns the newest screenshot run's list and the screenshot review's findings, each text through the Withholder", async () => {
    const { d, it1, finish, shot } = await seeded();
    await shot(1, "dark");
    const newest = await shot(2, "light", "the capture of items at 1280px, light failed: boom");
    await finish("review", "r1", { screenshot_review: true, screenshot_run_id: newest.id }, () => ({
      status: "succeeded", summary: "",
      data: { screenshot_review: { findings: [{ kind: "code", text: `breaks decision rule 2 (${SECRET})` }, { kind: "code", text: "breaks decision rule 1 on items at 390px" }], unverified: ["screenshots not captured: boom"], summary: "two rules" } },
    }));
    type Body = { screenshots: { run_id: string; captures: { page: string; width: number; theme: string }[]; reason: string }; screenshot_review: { findings: { kind: string; text: string }[]; unverified: string[] } };
    const body = await json<Body>(d, itemPath(it1.id));
    expect(body.screenshots.run_id).toBe(newest.id);
    expect(body.screenshots.captures.map((c) => `${c.page}-${c.width}-${c.theme}`)).toEqual(["items-390-light"]);
    expect(body.screenshots.reason).toBe("the capture of items at 1280px, light failed: boom");
    expect(body.screenshot_review.findings).toEqual([{ kind: "code", text: expect.stringMatching(/^\[withheld: /) }, { kind: "code", text: "breaks decision rule 1 on items at 390px" }]);
    expect(body.screenshot_review.unverified).toEqual(["screenshots not captured: boom"]);
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it("an item with no screenshot run has screenshots and screenshot_review null", async () => {
    const { d, it1 } = await seeded();
    expect(await json(d, itemPath(it1.id))).toMatchObject({ screenshots: null, screenshot_review: null });
  });

  it("serves an image its run lists, as a PNG data URL, and nothing else", async () => {
    const { storage, d, it1, shot } = await seeded();
    const run = await shot(1, "dark");
    await storage.put(screenshotKey(it1.id, run.id, "items", 390, "dark"), PNG);
    await storage.put(screenshotKey(it1.id, run.id, "items", 390, "light"), PNG);
    const q = (theme: string, runId: string = run.id) => `${SCREENSHOT_PATH}?item=${encodeURIComponent(it1.id)}&run=${runId}&page=items&width=390&theme=${theme}`;
    expect(await json(d, q("dark"))).toEqual({ data_url: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}` });
    // Stored, but not in the run's outcome; or another run: 404.
    expect((await get(d, q("light"))).status).toBe(404);
    expect((await get(d, q("dark", "run_other"))).status).toBe(404);
  });
});
