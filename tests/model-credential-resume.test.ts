// Resuming the model_credential pause is refused: it ends only when a credential is in the file.

import { afterEach, describe, expect, it } from "vitest";
import { RESUMABLE_PAUSES, parseResumeArgs } from "../src/resume-cmd.js";
import { resumePause } from "../src/ui/pause-api.js";
import { cleanupModelCredentialDirs, factory } from "./helpers/model-credential-factory.js";

afterEach(cleanupModelCredentialDirs);

describe("a missing model credential (design §5 Restarts, setup state)", () => {
  // Bug: Resume now (or `factory resume`) ends the pause while no credential exists, so the next claims fail.
  it("factory resume and the Needs-you Resume action refuse model_credential, and the pause stays", async () => {
    const f = await factory();
    await f.tick();
    expect(RESUMABLE_PAUSES).not.toContain("model_credential");
    expect(parseResumeArgs(["model_credential"])).toHaveProperty("error");
    expect(parseResumeArgs(["--all"])).toEqual({ pauses: expect.not.arrayContaining(["model_credential"]) });
    const pauses = { principal: async () => null, authorize: async () => ({ allow: true }), csrfToken: "t", log: f.log } as never;
    const r = await resumePause(f.d, pauses, { name: "model_credential" });
    expect(r.status).toBe(400);
    expect(await f.store.getClaimPause("model_credential")).not.toBeNull();
  });
});
