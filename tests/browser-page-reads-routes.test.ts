import { describe, expect, it } from "vitest";
import { BROWSER } from "../src/api/capabilities/browser.js";
import { REGISTRY } from "../src/api/index.js";
import { registryWrite } from "../src/api/registry.js";
import { Withholder } from "../src/ui/withhold.js";
import { pair, setup } from "./helpers/automation-pending-runs.js";
import type { ServerDeps } from "../src/ui/server.js";

const CLAIM = "/api/v1/browser/pending-read";
const post = (d: ServerDeps, path: string, body: unknown) => registryWrite(REGISTRY, d, path, body, new Withholder(d.scanner));
const ANSWER = { url: "https://a.example/", status: 200, site: "other", text: "hi" };

describe("the page-read routes", () => {
  it("are declared in the browser capability with permission source", () => {
    for (const path of [CLAIM, `${CLAIM}/:id/answer`, `${CLAIM}/:id/fail`]) {
      expect(BROWSER.find((c) => c.path === path)).toMatchObject({ method: "POST", permission: "source", area: "browser" });
    }
  });

  it("claim, answer and fail a job", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePageRead("r1", "https://a.example/");
    await store.enqueuePageRead("r2", "https://b.example/");
    const claimed = await post(d, CLAIM, { token });
    expect(claimed).toMatchObject({ status: 200, value: { job: { id: "r1", url: "https://a.example/" } } });
    expect(await post(d, `${CLAIM}/r1/answer`, { token, ...ANSWER })).toMatchObject({ status: 200, value: { recorded: true } });
    expect(JSON.parse((await store.getPageRead("r1"))!.answer!)).toEqual(ANSWER);
    await post(d, CLAIM, { token });
    expect(await post(d, `${CLAIM}/r2/fail`, { token, reason: "no tab" })).toMatchObject({ status: 200, value: { recorded: true } });
    expect(await store.getPageRead("r2")).toMatchObject({ status: "failed", reason: "no tab" });
    expect(await post(d, CLAIM, { token })).toMatchObject({ status: 200, value: { job: null } });
  });

  it("refuse 401 without a known token, 404 for an unknown job", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePageRead("r1", "https://a.example/");
    for (const t of [undefined, "", "nope"]) {
      expect((await post(d, CLAIM, { token: t })).status).toBe(401);
      expect((await post(d, `${CLAIM}/r1/answer`, { token: t, ...ANSWER })).status).toBe(401);
      expect((await post(d, `${CLAIM}/r1/fail`, { token: t, reason: "x" })).status).toBe(401);
    }
    expect((await post(d, `${CLAIM}/missing/answer`, { token, ...ANSWER })).status).toBe(404);
    expect((await post(d, `${CLAIM}/missing/fail`, { token, reason: "x" })).status).toBe(404);
  });

  it("refuse 409 for a job another source claimed or one already finished", async () => {
    const { store, d } = await setup();
    const token = await pair(d);
    await store.enqueuePageRead("r1", "https://a.example/");
    await store.enqueuePageRead("r2", "https://a.example/");
    await store.claimPageRead("other-source");
    expect((await post(d, `${CLAIM}/r1/answer`, { token, ...ANSWER })).status).toBe(409);
    expect((await post(d, `${CLAIM}/r1/fail`, { token, reason: "x" })).status).toBe(409);
    expect((await post(d, `${CLAIM}/r2/answer`, { token, ...ANSWER })).status).toBe(409);
    await post(d, CLAIM, { token });
    expect((await post(d, `${CLAIM}/r2/answer`, { token, ...ANSWER })).status).toBe(200);
    expect((await post(d, `${CLAIM}/r2/answer`, { token, ...ANSWER })).status).toBe(409);
    expect((await post(d, `${CLAIM}/r2/fail`, { token, reason: "x" })).status).toBe(409);
    expect(await store.getPageRead("r1")).toMatchObject({ status: "claimed", claimed_by: "other-source" });
  });
});
