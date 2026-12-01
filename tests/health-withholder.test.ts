// Health messages are egress-scanned: a secret value never reaches the API response.

import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctorChecks } from "../src/setup.js";
import { get, setupDoctor, uiFor } from "./helpers/git-fixture.js";

afterEach(() => {  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("health: messages pass through the Withholder", () => {
  it("canary: a secret value planted in the secret file is not in the API response", async () => {
    const canary = `canary-${randomBytes(12).toString("hex")}`;
    const { loaded } = await setupDoctor({ fileExtra: `GITHUB_TOKEN=${canary}\n` });
    const { port } = await uiFor(loaded);
    expect((await get(port, "/api/health")).body).not.toContain(canary);
  });

  it("canary: a secret value in a check's error message is withheld from the API response", async () => {
    const password = `key-${randomBytes(12).toString("hex")}`;
    const { loaded } = await setupDoctor({ ghKey: password, tokenError: new Error(`bad key ${password}`) });
    // The check itself carries the secret: only the Withholder keeps it off the page.
    expect((await doctorChecks(loaded)).some((c) => c.msg.includes(password))).toBe(true);

    const { port } = await uiFor(loaded);
    const api = await get(port, "/api/health");
    expect(api.body).not.toContain(password);
    const report = JSON.parse(api.body) as { checks: { status: string; msg: string }[] };
    expect(report.checks).toContainEqual({ status: "fail", msg: "[withheld: known_secret]" });
  });
});
