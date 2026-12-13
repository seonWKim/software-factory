// A copied `/retry +paths` or `/resolve +paths` line typed as a CLI note (design 04-gate-commands): read without its
// command word, so its paths widen the item; a `+paths` later on the first line is refused; the CLI reply names the new
// paths. Fakes only for the clock, the config and the scanner; the SQLite store, the CLI and the controller are real.

import { describe, expect, it } from "vitest";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { type LocalCliDeps, parseLocalCliArgs, runLocalCli, shortItemId } from "../src/core/local-cli.js";
import { withoutCommandWord } from "../src/shared/command-paths.js";
import type { UserId, WorkItemId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { LocalSource } from "../src/impl/source/local-source.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { PROJECT_KEY, newStore, system } from "./helpers/store.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";

const ME = "local:me@example.com" as UserId;
const WAITS = {
  retry: { stage: "RUNNING", blocked_reason: "run_failed:implement:scope_violation" },
  resolve: { stage: "REVIEW", blocked_reason: "merge_conflict_pending" },
} as const;
type Command = keyof typeof WAITS;

/** A local item that waits for `command`, allowed `src/a/`; `send` types the command in the CLI and lets the controller apply it. */
async function waiting(command: Command) {
  const clock = new FakeClock();
  const { store } = await newStore(clock);
  const controller = new ControllerRole({
    store, sources: [new LocalSource(store)], auth: new OwnerAuth(store), clock, config, log: silent, scanner: cleanScanner, repeated_failure_rule: false,
  });
  let n = 0;
  const deps: LocalCliDeps = { answers: { split: splitAnswers, detail: answersDetail }, store, identity: { user: ME, from: "git user.email" }, project: async () => PROJECT_KEY, read: async () => "body", newId: () => `id${++n}` };
  const id = (await runLocalCli(deps, { action: "create", title: "t", bodyFile: "b" })).lines[0] as WorkItemId;
  const r = await store.transition({
    id, expected_version: (await store.getWorkItem(id))!.version, actor: system, reason: "seed",
    patch: { ...WAITS[command], blocked_on: "human", allowed_paths: ["src/a/"], tier: 2 },
  });
  if (!r.ok) throw new Error(r.reason);
  const send = async (text: string) => {
    const a = parseLocalCliArgs(command, [id, text]);
    if ("error" in a) throw new Error(a.error);
    const out = await runLocalCli(deps, a);
    await controller.tickCommands();
    return out.lines[0]!;
  };
  const item = async () => (await store.getWorkItem(id))!;
  const queued = async (kind: string) => (await store.listRuns(id)).filter((x) => x.kind === kind && x.status === "queued");
  const state = async () => JSON.stringify([await item(), await store.listStateChanges(id), await store.listRuns(id)]);
  const refusals = async () => (await store.listItemMessages(id)).map((m) => m.body).filter((b) => b.includes("was not applied"));
  const note = async () => (await store.listStateChanges(id)).find((c) => c.reason === `${command}_requested`)?.detail?.note;
  return { id, send, item, queued, state, refusals, note };
}

describe("a copied command line as the CLI note", () => {
  it.each([["retry", "implement"], ["resolve", "resolve"]] as const)("/%s +paths widens allowed_paths and queues one %s run, as +paths alone does", async (command, kind) => {
    for (const text of [`/${command} +paths tests/x.test.ts\nkeep it small`, "+paths tests/x.test.ts\nkeep it small"]) {
      const f = await waiting(command);
      await f.send(text);
      expect(await f.refusals(), text).toEqual([]);
      expect(await f.item(), text).toMatchObject({ stage: "RUNNING", blocked_on: "none", allowed_paths: ["src/a/", "tests/x.test.ts"] });
      expect(await f.queued(kind), text).toHaveLength(1);
    }
  });

  it("the note keeps its text without the command word; a word that only starts like it is kept", async () => {
    const copied = await waiting("retry");
    await copied.send("/retry mind the flag");
    expect(await copied.note()).toBe("mind the flag");
    const other = await waiting("retry");
    await other.send("/retryable errors only");
    expect(await other.note()).toBe("/retryable errors only");
  });

  it.each(["retry", "resolve"] as const)("/%s with +paths after other words is refused with the right form; nothing changes and no run starts", async (command) => {
    for (const text of ["fix it +paths tests/x.test.ts", `/${command} fix it +paths tests/x.test.ts`]) {
      const f = await waiting(command);
      const before = await f.state();
      await f.send(text);
      expect(await f.state(), text).toBe(before);
      expect(await f.refusals(), text).toEqual([expect.stringContaining(`\`/${command} +paths <path>...\``)]);
    }
  });

  it("+paths on a line below the first stays note text", async () => {
    const f = await waiting("retry");
    await f.send("try again\nthe +paths form is not needed");
    expect(await f.note()).toBe("try again\nthe +paths form is not needed");
  });
});

describe("the CLI reply names the new paths", () => {
  it("retry and resolve add `with +paths ...` after the user, the covered paths left out", async () => {
    const r = await waiting("retry");
    expect(await r.send("/retry +paths src/a/old.ts tests/x.test.ts docs/y.md"))
      .toBe(`Retry for ${shortItemId(r.id)} is stored as ${ME} with +paths tests/x.test.ts docs/y.md; the factory applies it shortly. See \`factory task show ${shortItemId(r.id)}\`.`);
    const s = await waiting("resolve");
    expect(await s.send("/resolve +paths tests/x.test.ts")).toContain(`stored \`/resolve\` for ${s.id} as ${ME} with +paths tests/x.test.ts (command `);
  });

  it("no clause when the note names no new path, or a path the controller refuses", async () => {
    for (const text of ["try again", "+paths src/a/old.ts", "+paths ../x.ts"]) expect(await (await waiting("retry")).send(text), text).not.toContain("with +paths");
  });
});

describe("withoutCommandWord", () => {
  it("drops the word only as a whole first word of its own command", () => {
    expect(withoutCommandWord("/retry +paths a.ts\nnote", "/retry")).toBe("+paths a.ts\nnote");
    expect(withoutCommandWord("/retry\nnote", "/retry")).toBe("\nnote");
    for (const kept of ["/retryable", "/retry-all", "/resolve x", "please /retry x", "note\n/retry x", ""]) expect(withoutCommandWord(kept, "/retry")).toBe(kept);
  });
});
