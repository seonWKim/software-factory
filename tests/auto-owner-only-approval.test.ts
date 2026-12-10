import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalSourceFor, approvalSourceOf, approvedRefusal, lastApproval, specNotWaiting } from "../src/shared/commands.js";
import { AUTO_ACTOR, autoApproveRefusal } from "../src/shared/policy.js";
import { APPROVAL_SOURCE, APP_REQUEST_DETAIL } from "../src/shared/types.js";
import { APP_REQUEST } from "../src/shared/phase.js";
import type { StateChange, UserId, WorkItemId } from "../src/shared/types.js";
import { withApprovalSource } from "../src/impl/store/sql/rows.js";
import { loadCommands } from "../src/cli/index.js";
import type { Loaded } from "../src/load-config.js";
import type { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { AUTO, ME, autoFactory } from "./helpers/classifier.js";
import { buildCliWiring } from "../src/cli-wiring.js";

// The store the mocked `build` hands `factory status <id>`; set by the test that runs it.
let current: { store: FactoryStore; clock: FakeClock };
vi.mock("../src/compose.js", async (orig) => {
  const real = await orig<typeof import("../src/compose.js")>();
  return { ...real, build: async (loaded: Loaded) => ({ store: current.store, clock: current.clock, loaded, secrets: {}, close: async () => {} }) };
});

// wi_7103bf0a's owner-only decision (the owner's answer "1: Merge" came after auto approval and was refused).
const OWNER_ONLY = { text: "merge the Work and Tasks menus, or keep both", default: "keep both", owner_only: true };
const WITH_DEFAULT = { text: "Fail the job, or only warn?", default: "Fail the job", owner_only: false };

const approval = (f: Awaited<ReturnType<typeof autoFactory>>, id: WorkItemId) => f.changes(id).then((cs) => cs.find((c) => c.reason === "spec_approved"));

describe("auto mode and owner-only decisions", { timeout: 60_000 }, () => {
  it("a spec with an owner-only decision stays waiting in auto mode: auto mode does not approve it", async () => {
    const f = await autoFactory({ spec: { decisions: [WITH_DEFAULT, OWNER_ONLY] } });
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    await f.step();
    expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" });
    expect(await approval(f, id)).toBeUndefined();
    expect((await f.store.listRuns(id)).map((r) => r.kind)).toEqual(["triage"]);
    expect((await f.messages(id, "<!-- factory:spec:")).join("\n")).toContain("it has a decision only the owner can make");
  });

  it("the owner's answer to the waiting spec is applied, stored with its source `cli`", async () => {
    const f = await autoFactory({ spec: { decisions: [OWNER_ONLY] } });
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    expect((await f.cli(ME, { action: "command", command: "approve", id, text: "1: Merge" })).code).toBe(0);
    await f.step();
    const a = (await approval(f, id))!;
    expect(a.actor).toEqual({ kind: "user", id: ME });
    expect(a.detail).toMatchObject({ [APPROVAL_SOURCE]: "cli" });
  });

  it("auto mode approves a spec only when every decision has a default that is not owner-only", () => {
    const at = { tier: 2 as const, gate_path: null };
    expect(autoApproveRefusal({ ...at, decisions: [WITH_DEFAULT, { ...WITH_DEFAULT, text: "Name the step?" }] })).toBeNull();
    expect(autoApproveRefusal({ ...at, decisions: [] })).toBeNull();
    expect(autoApproveRefusal({ ...at, decisions: [WITH_DEFAULT, OWNER_ONLY] })).toBe("it has a decision only the owner can make");
    expect(autoApproveRefusal({ ...at, decisions: [{ ...WITH_DEFAULT, default: null }] })).toBe("it has a decision only the owner can make");
  });

  it("auto mode's approval of a spec whose decisions all have defaults stores its source `auto`", async () => {
    const f = await autoFactory({ spec: { decisions: [WITH_DEFAULT] } });
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    const a = (await approval(f, id))!;
    expect(a.actor).toEqual(AUTO);
    expect(a.detail).toMatchObject({ approved_by: AUTO_ACTOR, [APPROVAL_SOURCE]: "auto" });
    expect(approvalSourceOf(a)).toBe("auto");
  });
});

describe("the approval source", () => {
  it("a person's /approve is stored as cli, dashboard or chat by where it came from", () => {
    expect(approvalSourceFor("cli:id1", false)).toEqual({ [APPROVAL_SOURCE]: "cli" });
    expect(approvalSourceFor("app-7", true)).toEqual({ [APPROVAL_SOURCE]: "dashboard" });
    expect(approvalSourceFor("proposal:p1:0", false)).toEqual({ [APPROVAL_SOURCE]: "chat" });
    expect(approvalSourceFor("github:42", false)).toEqual({ [APPROVAL_SOURCE]: "chat" });
  });

  it("the store reads a dashboard request's tag by the key the request path writes", () => {
    expect(APP_REQUEST_DETAIL).toBe(APP_REQUEST);
  });

  it("the store stamps auto mode's and the dashboard's approvals, and keeps a source its writer named", () => {
    const user = { kind: "user" as const, id: ME }, auto = { kind: "system" as const, id: AUTO_ACTOR };
    expect(withApprovalSource(auto, "spec_approved", { approved_by: AUTO_ACTOR })).toEqual({ approved_by: AUTO_ACTOR, [APPROVAL_SOURCE]: "auto" });
    expect(withApprovalSource(user, "spec_approved", { [APP_REQUEST]: 3 })).toEqual({ [APP_REQUEST]: 3, [APPROVAL_SOURCE]: "dashboard" });
    expect(withApprovalSource(user, "spec_approved", { [APPROVAL_SOURCE]: "chat" })).toEqual({ [APPROVAL_SOURCE]: "chat" });
    // Not an approval, or an approval that shows no source: stored as written.
    expect(withApprovalSource(auto, "local_merged", null)).toBeNull();
    expect(withApprovalSource(user, "spec_approved", null)).toBeNull();
  });

  it("an approval stored before the source was kept reads as unknown, and is not rewritten", async () => {
    const f = await autoFactory({ spec: { decisions: [OWNER_ONLY] } });
    const id = await f.create();
    await f.step();
    const it0 = (await f.store.getWorkItem(id))!;
    // An approval as it was written before this change: a person's, with no source in its detail.
    const t = await f.store.transition({ id, expected_version: it0.version, patch: { stage: "RUNNING", blocked_on: "none", blocked_reason: null }, actor: { kind: "user", id: ME }, reason: "spec_approved" });
    expect(t.ok).toBe(true);
    const a = (await approval(f, id))!;
    expect(a.detail).toBeNull();
    expect(approvalSourceOf(a)).toBe("unknown");
    expect(approvedRefusal(specNotWaiting("implementing"), [a])).toContain("through an unknown source (source `unknown`)");
  });
});

describe("a late /approve", { timeout: 60_000 }, () => {
  it("names who approved the spec, when, and by which source, not a bare refusal", async () => {
    const f = await autoFactory({ spec: { decisions: [WITH_DEFAULT] } });
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    await f.approveRun(id);
    const a = (await approval(f, id))!;
    expect((await f.store.getWorkItem(id))!.blocked_reason).not.toBe("spec_pending");
    const late = await f.cli(ME, { action: "command", command: "approve", id, text: "1: Fail the job" });
    expect(late.code).toBe(1);
    expect(late.lines.join("\n")).toMatch(new RegExp(`^\`/approve\` was not applied: the spec was already approved by \`${AUTO_ACTOR}\` at ${a.at} through auto mode \\(source \`auto\`\\), so this \`/approve\` changed nothing \\(the item is [^)]+\\)\\.$`));
  });

  it("the controller's refusal of a late /approve on an implementing item names the approval too", async () => {
    const f = await autoFactory();
    const id = await f.create();
    await f.step();
    expect((await f.cli(ME, { action: "command", command: "approve", id, text: "" })).code).toBe(0);
    // The implement run is queued, not yet run: a second /approve reaches the controller (the CLI leaves it to it).
    await f.controller.tickIntake();
    await f.controller.tickRuns();
    expect(await f.store.getWorkItem(id)).toMatchObject({ stage: "RUNNING", blocked_on: "none" });
    const a = (await approval(f, id))!;
    expect((await f.cli(ME, { action: "command", command: "approve", id, text: "" })).code).toBe(0);
    await f.controller.tickIntake();
    await f.controller.tickRuns();
    const refused = (await f.store.listItemMessages(id)).filter((m) => m.marker.startsWith("<!-- factory:refused:")).map((m) => m.body);
    expect(refused).toContain(`\`/approve\` was not applied: the spec was already approved by \`${ME}\` at ${a.at} through the CLI (source \`cli\`), so this \`/approve\` changed nothing (the item is implementing).`);
  });

  it("keeps a refusal that is not about an approved spec, and one with no approval before it", () => {
    const approved = { reason: "spec_approved", actor: { kind: "user", id: ME as UserId }, at: "2026-11-29T10:00:00.000Z", detail: { [APPROVAL_SOURCE]: "dashboard" } } as unknown as StateChange;
    const revised = { ...approved, reason: "spec_revision_requested", detail: null } as StateChange;
    expect(approvedRefusal("the work item is closed", [approved])).toBe("the work item is closed");
    expect(approvedRefusal(specNotWaiting("triaging"), [])).toBe(specNotWaiting("triaging"));
    // A /revise after the approval: the spec it approved is gone.
    expect(lastApproval([approved, revised])).toBeNull();
    expect(approvedRefusal(specNotWaiting("triaging"), [approved, revised])).toBe(specNotWaiting("triaging"));
    expect(approvedRefusal(specNotWaiting("implementing"), [approved])).toContain(`by \`${ME}\` at 2026-11-29T10:00:00.000Z through the dashboard (source \`dashboard\`)`);
  });
});

describe("factory status <id>", { timeout: 60_000 }, () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows the approval's source and time on its state change", async () => {
    const f = await autoFactory({ spec: { decisions: [WITH_DEFAULT] } });
    await f.mode("auto");
    const id = await f.create();
    await f.step();
    current = { store: f.store, clock: f.clock };
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: string) => void out.push(l));
    const loaded = { root: "/x", stateDir: "/x", file: {}, config: { repo: { owner: "o", name: "r" }, local_only: true, settings: { defaults: {}, projects: {} } } } as unknown as Loaded;
    const cmd = (await loadCommands()).get("status")!;
    expect(await cmd.run([id, "--json"], { name: "status", usage: "", wiring: buildCliWiring(), load: async () => loaded })).toBe(0);
    const shown = JSON.parse(out.join("\n")) as { state_changes: StateChange[] };
    const a = shown.state_changes.find((c) => c.reason === "spec_approved")!;
    expect(a.detail).toMatchObject({ [APPROVAL_SOURCE]: "auto" });
    expect(a.at).toBe((await approval(f, id))!.at);
    expect(typeof a.at).toBe("string");
  });
});
