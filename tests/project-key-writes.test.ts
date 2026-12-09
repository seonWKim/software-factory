import { describe, expect, it } from "vitest";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { readProjectLabel, saveProjectLabel } from "../src/core/project-labels.js";
import { resolveProject } from "../src/impl/github/forge.plugin.js";
import { FakeAuth } from "./helpers/fakes/runner.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { PROJECT, alice, cleanScanner, config, issueRef, recordingLog, triageSpec } from "./helpers/fakes/config.js";
import { claimNext } from "./helpers/bus-claim.js";
import { issue, system, w1 } from "./helpers/store.js";
import { KEY, NODE_ID, rawStore } from "./helpers/project-key.js";

describe("writes use the key", () => {
  it("intake and a controller transition write only the key; the store refuses owner/name", async () => {
    const f = await rawStore();
    const source = new FakeSource();
    const forge = new FakeForge(source);
    const controller = new ControllerRole({ store: f.store, source, forge, auth: new FakeAuth(), clock: f.clock, config, log: recordingLog(), scanner: cleanScanner });
    source.queue.push({ kind: "item_requested", source: issueRef(7), requester: alice, title: "t", body: "b" });
    await controller.tickIntake();
    const run = (await claimNext(f.store, f.clock, w1, ["triage"]))!;
    await f.store.completeRun(run.id, run.lease!.token, { status: "succeeded", summary: "s", data: { spec: triageSpec } });
    await controller.tickRuns();
    // A merge of a PR no item knows writes an unreviewed_merges row.
    forge.queue.push({ kind: "change_merged", change_ref: "77", head_branch: "feature/x", merge_sha: "m77", merger: alice });
    await controller.tickIntake();

    expect(await f.projects()).toEqual([PROJECT.key, PROJECT.key]);
    expect((await f.store.listStateChanges((await f.store.listWorkItems(1))[0]!.id)).length).toBeGreaterThan(1);
    await expect(f.store.createWorkItem({ ...issue(8), project: "o/r" }, system)).rejects.toThrow(/project key/);
    await expect(f.store.recordUnreviewedMerge({ project: "o/r", change_ref: "1", merge_sha: "m", merger_id: null })).rejects.toThrow(/project key/);
    expect(await f.projects()).toEqual([PROJECT.key, PROJECT.key]);
  });

  it("after a rename (same node ID, new path) lookups by key still find the items created before it", async () => {
    const f = await rawStore();
    await saveProjectLabel(f.store, { key: KEY, label: "github.com/o/r" });
    const { item } = await f.store.createWorkItem({ ...issue(1), project: KEY }, system);
    await f.store.transition({ id: item.id, expected_version: 1, patch: { change_ref: "12", merge_sha: "m12" }, actor: system, reason: "x" });

    // Startup after the rename: GitHub returns the same node ID under the new path.
    const renamed = await resolveProject({ repoIdentity: async () => ({ node_id: NODE_ID, owner: "new-owner", name: "r2", host: "github.com" }) }, { owner: "o", name: "r" });
    expect(renamed.key).toBe(KEY);
    expect(await saveProjectLabel(f.store, renamed)).toBe(true);
    expect(await saveProjectLabel(f.store, renamed)).toBe(false); // a second startup changes nothing
    expect(await readProjectLabel(f.store, KEY)).toBe("github.com/new-owner/r2");

    expect((await f.store.getWorkItemByPr(renamed.key, "12"))?.id).toBe(item.id);
    expect((await f.store.getWorkItemByMergeSha(renamed.key, "m12"))?.id).toBe(item.id);
  });
});
