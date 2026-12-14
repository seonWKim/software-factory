// A missing model credential is one setup state (design §5 Restarts, RFC 0024 WP1): with an empty secret file no
// worker claims an agent run, queued items say they wait for a model credential, Needs you shows one row with the
// fix, and the queued run starts by itself once the credential is in the file, with no restart and no /retry.

import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { RELOAD_MS } from "../src/impl/secrets/env-file-secret-store.js";
import { whyText } from "../web/src/lib/format.js";
import { TOKEN, cleanupModelCredentialDirs, factory } from "./helpers/model-credential-factory.js";

afterEach(cleanupModelCredentialDirs);

describe("a missing model credential (design §5 Restarts, setup state)", () => {
  // Bug: every queued run is claimed and fails as `exception`, is retried, and one missing setting shows as a failed
  // item, a zero-token alarm and a model_stall pause in Needs you.
  it("an empty secret file: two ticks claim no agent run, fail nothing, and Needs you shows one row with the fix", async () => {
    const f = await factory();
    await f.tick();
    await f.tick();
    expect(f.runner.specs).toEqual([]);
    expect(await f.store.listRunsFinishedWithin(3_600_000)).toEqual([]);
    expect((await f.store.listRuns(f.item.id)).map((r) => [r.kind, r.status])).toEqual([["triage", "queued"]]);
    const o = await f.overview();
    expect(o.system_actions).toEqual([{ code: "model_credential", text: "Add a model credential", command: "Add model credential, or npm run setup", until: null }]);
    expect(o.needs_you).toBe(1);
    expect(whyText((await f.row()).why)).toBe("Waiting for a model credential");
    // One warning for the store-wide pause, from the tick that started it, not one per tick or per worker.
    expect(f.log.lines.filter((l) => l.msg.startsWith("model credential missing"))).toHaveLength(1);
  });

  // Bug: the secret file is read once per process, or the pause never ends, so the queued run waits for a restart
  // or a `/retry` after the owner ran `npm run setup`.
  it("once the credential is in the file, the next tick ends the pause and claims the queued run, with no /retry", async () => {
    const f = await factory();
    await f.tick();
    const [queued] = await f.store.listRuns(f.item.id);
    writeFileSync(f.file, `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
    f.clock.advance(RELOAD_MS);
    await f.tick();
    expect(await f.store.getClaimPause("model_credential")).toBeNull();
    expect((await f.store.getRun(queued!.id))!.status).toBe("succeeded");
    expect(f.runner.specs.map((s) => s.role)).toEqual(["triage"]);
    expect((await f.overview()).system_actions).toEqual([]);
    expect(await f.store.listStateChanges(f.item.id)).not.toContainEqual(expect.objectContaining({ reason: "run_retry_scheduled" }));
  });
});
