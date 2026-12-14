// The times the chat's model reads (design 04-chat-status): local, with their day, in every feature result, while the
// capability's own answer stays in UTC. The time zone is fixed to the one the wrong reply was given in.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registryOf } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { callFeatureTool } from "../src/core/chat-agent-tools.js";
import { readDigest } from "../src/core/chat-digest.js";
import { localTimes } from "../src/shared/plain-words.js";
import { Withholder } from "../src/ui/withhold.js";
import { seeded } from "./ui-api-fixtures.js";

const realTz = process.env.TZ;
beforeAll(() => { process.env.TZ = "Asia/Seoul"; });
afterAll(() => {
  if (realTz === undefined) delete process.env.TZ;
  else process.env.TZ = realTz;
});

const NOW = new Date("2026-12-13T20:57:00.000Z"); // 05:57 on 14 December in Seoul
const PASSED = "2026-12-13T13:46:00.000Z";
const LOCAL = "yesterday 22:46 (7 hours ago)";

describe("the times of a feature result", () => {
  it("call_feature says a review that passed at 13:46 UTC passed yesterday at 22:46, and the date it read that on", async () => {
    const r = await callFeatureTool(async () => ({ status: 200, value: { item: { runs: [{ kind: "review", finished_at: PASSED }] } } }), () => NOW).call({ id: "items.get" });
    expect(r).toEqual({ ok: true, content: { id: "items.get", read_at: "2026-12-14 05:57 +09:00", result: { item: { runs: [{ kind: "review", finished_at: LOCAL }] } } } });
  });

  it("a read sent with the question says them the same way", async () => {
    const text = await readDigest(async () => ({ status: 200, value: { history: [{ at: PASSED }] } }), NOW);
    expect(JSON.parse(text!)).toEqual({ id: "overview.brief", read_at: "2026-12-14 05:57 +09:00", result: { history: [{ at: LOCAL }] } });
  });

  it("no UTC time of a real item is left for the model, and the capability itself still answers UTC", async () => {
    const { d, items } = await seeded();
    const read = (id: string, input: unknown) => callCapability(registryOf(d), d, id, input, new Withholder(d.scanner));
    const own = JSON.stringify((await read("items.get", { id: items.approve.id })).value);
    const r = await callFeatureTool(read, () => d.clock.now()).call({ id: "items.get", input: { id: items.approve.id } });
    expect(own).toMatch(/"updated_at":"\d{4}-\d\d-\d\dT[\d:.]+Z"/);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/\d{4}-\d\d-\d\dT[\d:.]+Z/);
  });
});

describe("localTimes", () => {
  it.each([
    ["a time in a sentence", `approved by the owner at ${PASSED} through the CLI (2026-12-13T13:46Z).`, `approved by the owner at ${LOCAL} through the CLI (${LOCAL}).`],
    ["a log line, which is JSON text", `{"at":"${PASSED}","msg":"claimed"}`, `{"at":"${LOCAL}","msg":"claimed"}`],
  ])("makes %s local", (_, text, local) => expect(localTimes(text, NOW)).toBe(local));

  it.each([
    ["a day", "2026-12-13"], ["an ID that holds a time", `daily:${PASSED}`], ["a link", `https://example.com/?since=${PASSED}`],
    ["a string in code", `+const at = new Date("${PASSED}");`], ["JSON text with no time", '{ "a": 1 }'],
  ])("leaves %s as it is", (_, text) => expect(localTimes(text, NOW)).toBe(text));
});
