import { describe, expect, it } from "vitest";
import { detectAlarms } from "../src/core/alarms.js";
import { ALARM_DEFAULTS } from "../src/core/config.js";
import { WORKER_KINDS } from "../src/core/settings.js";
import { loadRunKinds } from "../src/worker/run-kind.js";
import { BUILD_COMMAND, screenshotRun } from "../src/worker/runs/screenshot/screenshot.run.js";
import { capturePages, parseScreenshotReview, sectionNotShownLine } from "../src/shared/screenshots.js";
import { requestThenTick } from "./helpers/request-then-tick.js";
import { PAGES_TS, PNG, fakeBrowser, harness, signal } from "./helpers/screenshot-fakes.js";

// Screenshots of changed pages before merge (design 04-screenshots): the screenshot run, its review and the zero-token alarm.

describe("the screenshot run and its review", () => {
  it("is a run kind every worker claims, with its run file, in a folder", async () => {
    expect(WORKER_KINDS).toContain("screenshot");
    expect((await loadRunKinds()).get("screenshot")).toMatchObject({ name: "screenshot", folder: true });
  });

  it("builds the branch, then captures with the browser it is handed", async () => {
    const h = await harness();
    const it1 = await h.inReview();
    await h.review(it1, "pass");
    const run = (await requestThenTick(h.store, h.clock, "w1", ["screenshot"]))!;
    const handle = await h.sandbox.create({ repo: "/repo", branch: "factory/x", base_ref: "main" });
    const f = fakeBrowser();
    const kind = screenshotRun(f.browser);
    const data = await kind.execute(h.worker, { run, item: it1, ctx: {} as never, signal, model: "cheap", step: (_id, fn) => fn({} as never), handle });
    expect(h.sandbox.commands).toEqual(expect.arrayContaining(["npm ci", BUILD_COMMAND.join(" ")]));
    // The browser's commands go to the run's sandbox, on its handle.
    expect(f.opened).toHaveLength(1);
    await f.opened[0]!(["echo", "in-sandbox"], { env: {} });
    expect(h.sandbox.commands).toContain("echo in-sandbox");
    expect(data).toMatchObject({ reason: null, review_run_id: run.input?.review_run_id });
    expect((data.captures as unknown[]).length).toBe(capturePages(PAGES_TS).length * 4);
    expect([...h.storage.data.keys()].every((k) => k.startsWith(`${it1.id}/${run.id}/`))).toBe(true);
  });

  it("a failed build is a reason, never a run failure, and captures nothing", async () => {
    const h = await harness({ exits: { [BUILD_COMMAND.join(" ")]: 1 } });
    const it1 = await h.inReview();
    await h.review(it1, "pass");
    const run = (await requestThenTick(h.store, h.clock, "w1", ["screenshot"]))!;
    const handle = await h.sandbox.create({ repo: "/repo", branch: "factory/x", base_ref: "main" });
    const f = fakeBrowser();
    const data = await screenshotRun(f.browser).execute(h.worker, { run, item: it1, ctx: {} as never, signal, model: "cheap", step: (_id, fn) => fn({} as never), handle });
    expect(data).toMatchObject({ captures: [], reason: expect.stringMatching(/^the build failed/) });
    expect(f.opened).toEqual([]);
  });

  it("with no Chrome: the run ends with its reason, one screenshot review lists it as not captured and posts one comment; no state changes", async () => {
    const h = await harness();
    const it1 = await h.inReview();
    await h.review(it1, "pass");
    const before = await h.state(it1);
    // The worker's screenshot run: Chrome's browser, through the sandbox, finds no capture script in the fake folder.
    while (await requestThenTick(h.store, h.clock, () => h.worker.tick())) await h.controller.tickRuns();
    await h.controller.tickRuns();
    const [shot] = await h.runs(it1, "screenshot");
    expect(shot).toMatchObject({ status: "succeeded", outcome: { data: { captures: [], reason: "the checkout has no scripts/responsive/capture.mjs" } } });
    const followUp = (await h.runs(it1, "review")).filter((r) => r.input?.screenshot_review === true);
    expect(followUp).toHaveLength(1);
    expect(followUp[0]).toMatchObject({
      idempotency_key: `${it1.id}:review:screenshots:${shot!.id}`,
      input: { screenshot_review: true, screenshot_run_id: shot!.id, screenshots: { captures: [], reason: "the checkout has no scripts/responsive/capture.mjs" } },
    });
    // No agent ran for a review with nothing to look at.
    expect(h.runner.specs).toEqual([]);
    const [comment, ...more] = await h.comments(it1);
    expect(more).toEqual([]);
    expect(comment).toContain("- screenshots not captured: the checkout has no scripts/responsive/capture.mjs");
    expect(await h.state(it1)).toEqual(before);
    // Every run is acknowledged; nothing else is queued.
    expect((await h.store.listUnacknowledgedRuns(20)).filter((r) => r.work_item_id === it1.id)).toEqual([]);
  });

  it("with captures: the reviewer gets the images and its findings post as one comment of kind code; no state changes", async () => {
    const h = await harness();
    const it1 = await h.inReview();
    await h.review(it1, "pass");
    const before = await h.state(it1);
    const captures = [{ page: "items", width: 390, theme: "dark", key: `${it1.id}/run_x/items-390-dark.png` }];
    await h.storage.put(captures[0]!.key, PNG);
    await h.finish("screenshot", { status: "succeeded", summary: "", data: { captures, reason: null } });
    await h.controller.tickRuns();
    while (await requestThenTick(h.store, h.clock, () => h.worker.tick())) await h.controller.tickRuns();
    await h.controller.tickRuns();
    expect(h.runner.specs).toHaveLength(1);
    expect(h.runner.specs[0]!.prompt).toContain("`.factory-screenshots/items-390-dark.png`: page items, 390px, dark");
    expect(h.runner.specs[0]!.prompt).toContain("design-system/patterns.md");
    const done = (await h.runs(it1, "review")).find((r) => r.input?.screenshot_review === true)!;
    expect(done.outcome).toMatchObject({ status: "succeeded", data: { screenshot_review: { findings: [{ kind: "code", text: "breaks decision rule 1 on items at 390px, dark" }], unverified: [] } } });
    expect(done.outcome?.status === "succeeded" && done.outcome.data.review).toBeUndefined();
    const [comment, ...more] = await h.comments(it1);
    expect(more).toEqual([]);
    expect(comment).toContain("- breaks decision rule 1 on items at 390px, dark");
    expect(await h.state(it1)).toEqual(before);
  });

  it("lists, per changed page, whether its changed section appeared; a section that did not is listed under unverified", async () => {
    const h = await harness();
    h.runner.script.review = () => ({ output: { verdict: "pass", tier: 2, findings: [], summary: "two pages", changed_pages: [
      { page: "rules", section: "Waiting for you", shown: true },
      { page: "tasks", section: "Needs you, Check group", shown: false },
    ] } });
    const it1 = await h.inReview();
    await h.review(it1, "pass");
    const captures = [{ page: "rules", width: 1280, theme: "light", key: `${it1.id}/run_x/rules-1280-light.png` }];
    await h.storage.put(captures[0]!.key, PNG);
    await h.finish("screenshot", { status: "succeeded", summary: "", data: { captures, reason: null } });
    await h.controller.tickRuns();
    while (await requestThenTick(h.store, h.clock, () => h.worker.tick())) await h.controller.tickRuns();
    await h.controller.tickRuns();
    expect(h.runner.specs[0]!.prompt).toContain("`changed_pages`");
    expect((h.runner.specs[0]!.output_schema as { properties: Record<string, unknown> }).properties.changed_pages).toBeDefined();
    const done = (await h.runs(it1, "review")).find((r) => r.input?.screenshot_review === true)!;
    const stored = done.outcome?.status === "succeeded" ? parseScreenshotReview(done.outcome.data.screenshot_review) : null;
    expect(stored?.pages).toEqual([
      { page: "rules", section: "Waiting for you", shown: true },
      { page: "tasks", section: "Needs you, Check group", shown: false },
    ]);
    expect(stored?.unverified).toContain(sectionNotShownLine({ page: "tasks", section: "Needs you, Check group" }));
    expect(stored?.unverified.some((u) => u.includes("Waiting for you"))).toBe(false);
    const [comment] = await h.comments(it1);
    expect(comment).toMatch(/Changed pages:\n- rules: Waiting for you: shown in the screenshots\n- tasks: Needs you, Check group: not shown in the screenshots/);
    expect(comment).toContain(`- ${sectionNotShownLine({ page: "tasks", section: "Needs you, Check group" })}`);
  });

  it("reads a stored screenshot review with no pages (an older one) as none, and drops a malformed page entry", () => {
    expect(parseScreenshotReview({ findings: [], unverified: [], summary: "" })?.pages).toEqual([]);
    expect(parseScreenshotReview({ findings: [], unverified: [], summary: "", pages: [{ page: " rules ", section: "In effect", shown: true }, { page: "x" }, { page: "", section: "s", shown: false }] })?.pages)
      .toEqual([{ page: "rules", section: "In effect", shown: true }]);
  });

  it("a finished screenshot run and screenshot review add their tokens to the item's token_cost", async () => {
    const h = await harness();
    const it1 = await h.inReview();
    await h.review(it1, "pass");
    const cost = async () => (await h.store.getWorkItem(it1.id))!.token_cost;
    const before = await cost();
    await h.finish("screenshot", { status: "succeeded", summary: "", data: { captures: [], reason: "no chrome", tokens: 7 } });
    await h.controller.tickRuns();
    expect(await cost()).toBe(before + 7);
    await h.finish("review", { status: "succeeded", summary: "", data: { screenshot_review: { findings: [], unverified: [], summary: "" }, tokens: 40 } });
    await h.controller.tickRuns();
    expect(await cost()).toBe(before + 47);
    // Applied once: a second tick adds nothing.
    await h.controller.tickRuns();
    expect(await cost()).toBe(before + 47);
  });

  it("a failed screenshot run still queues the screenshot review, with the failure as its reason", async () => {
    const h = await harness();
    const it1 = await h.inReview();
    await h.review(it1, "pass");
    await h.finish("screenshot", { status: "failed", error_code: "lease_lost", detail: "x", infra: true });
    await h.controller.tickRuns();
    const followUp = (await h.runs(it1, "review")).find((r) => r.input?.screenshot_review === true);
    expect(followUp?.input?.screenshots).toEqual({ captures: [], reason: "the screenshot run failed (lease_lost)" });
    // Not retried: the one screenshot run.
    expect(await h.runs(it1, "screenshot")).toHaveLength(1);
  });
});

describe("the zero-token alarm", () => {
  it("never counts a screenshot review that had no image (it starts no agent); a review that ran one still counts", () => {
    const now = new Date("2026-11-23T12:00:00.000Z");
    const review = (i: number, input: object | null) => ({
      id: `run_${i}`, work_item_id: `wi_${i}`, kind: "review", status: "succeeded", finished_at: `2026-11-23T11:5${i}:00.000Z`,
      input, outcome: { status: "succeeded", summary: "", data: {} },
    }) as never;
    const noImage = { screenshot_review: true, screenshots: { captures: [], reason: "no Chrome" } };
    const withImage = { screenshot_review: true, screenshots: { captures: [{ page: "items", width: 390, theme: "light", key: "k" }], reason: null } };
    const zero = (input: object | null) => detectAlarms({ runs: [0, 1, 2].map((i) => review(i, input)), restarts: [], now, settings: ALARM_DEFAULTS }).map((f) => f.pattern);
    expect(zero(noImage)).toEqual([]);
    expect(zero(withImage)).toEqual(["zero_tokens"]);
    expect(zero(null)).toEqual(["zero_tokens"]);
  });
});
