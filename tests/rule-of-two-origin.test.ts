// Rule of Two: the owner's approvals apart from an agent session's (design 10-event-outbound). The CLI reads an
// agent-session marker and stores write origin `agent` on its command row; the controller keeps that origin on the
// approval, which personApproved does not count; `factory stats` counts both from the stored command rows.

import { describe, expect, it } from "vitest";
import { agentSession, cliWriteOrigin } from "../src/cli/support.js";
import { runLocalCli } from "../src/core/local-cli-run.js";
import { collectStats, formatStatsText } from "../src/core/stats.js";
import { answersDetail, splitAnswers } from "../src/shared/command-notes.js";
import { personApproved } from "../src/controller/units/transitions/transitions.unit.js";
import type { UserId, WorkItemId } from "../src/shared/types.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { ME, autoFactory } from "./helpers/classifier.js";
import { human, issue, newStore } from "./helpers/store.js";

type Factory = Awaited<ReturnType<typeof autoFactory>>;
const DAY = 86_400_000;

/** `factory approve <id>` from a CLI whose environment carries the agent marker (write origin `agent`). */
async function agentApprove(f: Factory, id: WorkItemId) {
  return runLocalCli({
    answers: { split: splitAnswers, detail: answersDetail }, store: f.store, identity: { user: ME as UserId, from: "git user.email" },
    project: async () => f.project.key, read: async () => "", newId: () => `agent-${Math.random()}`, write_origin: cliWriteOrigin({ SF_AGENT_SESSION: "1" }),
  }, { action: "command", command: "approve", id, text: "" });
}

const approveRows = async (f: Factory) => (await f.store.listCliCommandsAfter(0, 100)).filter((c) => c.command === "approve");

describe("the agent-session marker", () => {
  it("SF_AGENT_SESSION, CLAUDECODE=1 and CODEX_SANDBOX each mark an agent session; none marks the owner's terminal", () => {
    expect(cliWriteOrigin({ SF_AGENT_SESSION: "1" })).toBe("agent");
    expect(cliWriteOrigin({ CLAUDECODE: "1" })).toBe("agent");
    expect(cliWriteOrigin({ CODEX_SANDBOX: "seatbelt" })).toBe("agent");
    expect(cliWriteOrigin({})).toBe("human_command");
    expect(agentSession({ CLAUDECODE: "0", SF_AGENT_SESSION: "", CODEX_SANDBOX: " " })).toBe(false);
  });
});

describe("Rule of Two: an agent session's approve", { timeout: 60_000 }, () => {
  it("stores write origin agent on its command row, is applied with that origin, and does not start the held run", async () => {
    const f = await autoFactory();
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    expect(await f.store.getWorkItem(id)).toMatchObject({ blocked_reason: "rule_of_two" });

    expect((await agentApprove(f, id)).code).toBe(0);
    expect((await approveRows(f)).map((c) => [c.origin, c.write_origin])).toEqual([["cli", "agent"]]);
    await f.step();

    const approval = (await f.changes(id)).find((c) => c.reason === "rule_of_two_approved")!;
    expect(approval.actor).toEqual({ kind: "user", id: ME });
    expect(approval.detail).toMatchObject({ write_origin: "agent" });
    expect(personApproved(await f.changes(id))).toBe(false);
    expect(await f.store.getWorkItem(id)).toMatchObject({ blocked_on: "human", blocked_reason: "rule_of_two" });
    expect((await f.store.listRuns(id)).map((r) => r.kind)).toEqual(["triage"]);
  });

  it("the owner's interactive approve, with no marker, still stores human_command and starts the held run", async () => {
    const f = await autoFactory();
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    await f.approveRun(id);
    expect((await approveRows(f)).map((c) => [c.origin, c.write_origin])).toEqual([["cli", "human_command"]]);
    const approval = (await f.changes(id)).find((c) => c.reason === "rule_of_two_approved")!;
    expect(approval.detail?.write_origin).toBeUndefined();
    expect(personApproved((await f.changes(id)).slice(0, (await f.changes(id)).indexOf(approval) + 1))).toBe(true);
    expect((await f.store.listRuns(id)).map((r) => r.kind)).toContain("implement");
  });

  it("after an agent session's approve, the owner's approve still starts the held run", async () => {
    const f = await autoFactory();
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    await agentApprove(f, id);
    await f.step();
    await f.approveRun(id);
    expect((await approveRows(f)).map((c) => c.write_origin)).toEqual(["agent", "human_command"]);
    expect((await f.store.listRuns(id)).map((r) => r.kind)).toContain("implement");
  });
});

describe("personApproved", () => {
  const auto = { actor: { kind: "system" as const, id: "system:auto" } };
  const owner = { actor: { kind: "user" as const, id: "local:owner" as UserId } };
  const agent = { ...owner, detail: { write_origin: "agent" } };
  it("skips an agent session's change: auto mode's approval before it still decides; the owner's still counts", () => {
    expect(personApproved([auto, agent])).toBe(false);
    expect(personApproved([auto, owner, agent])).toBe(true);
    expect(personApproved([auto, owner])).toBe(true);
  });
});

describe("factory stats: Rule of Two approvals by origin", () => {
  const config = { weights: { none: 0, minor: 1, major: 3, critical: 10 }, min_sample: 1 };

  it("counts the stored approve rows of the last 30 days, owner and agent, and prints both", async () => {
    const clock = new FakeClock("2026-11-01T00:00:00.000Z");
    const { store } = await newStore(clock);
    const append = (key: string, write_origin: "human_command" | "agent", command = "approve") =>
      store.appendCliCommand({ key: `cli:${key}`, actor: "local:owner", command, args: { item: "wi_1" }, write_origin });
    await append("old", "agent");
    clock.advance(31 * DAY);
    await append("o1", "human_command");
    await append("o2", "human_command");
    await append("a1", "agent");
    await append("r1", "agent", "reject");
    await store.recordAgentWrite({ key: "gate-1", command: "approve", args: [], actor: "local:owner" as UserId, mode: "ask_all" });

    const report = await collectStats(store, config);
    expect(report.approvals).toEqual({ owner: 2, agent: 1 });
    const lines = formatStatsText(report).split("\n");
    expect(lines).toContain("Rule of Two approvals by the owner (last 30 days): 2");
    expect(lines).toContain("Rule of Two approvals by agent sessions (last 30 days): 1");
  });

  it("no backfill: rows keep the origin stored when they were appended; a row with none and an approval with no row are not counted", async () => {
    const { store } = await newStore();
    await store.appendCliCommand({ key: "cli:before-marker", actor: "local:owner", command: "approve", args: {}, write_origin: "human_command" });
    await store.appendCliCommand({ key: "cli:no-origin", actor: "local:owner", command: "approve", args: {} });
    await store.db.run("UPDATE inbound_commands SET write_origin = NULL WHERE command_key = 'cli:no-origin'");
    const { item } = await store.createWorkItem(issue(1), human);
    await store.transition({ id: item.id, expected_version: item.version, actor: human, reason: "spec_approved", patch: { stage: "RUNNING" } });

    expect(await store.countApprovalsByOrigin(30 * DAY)).toMatchObject({ owner: 1, agent: 0 });
    expect((await collectStats(store, config)).approvals).toEqual({ owner: 1, agent: 0 });
  });
});
