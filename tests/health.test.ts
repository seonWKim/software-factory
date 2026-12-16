// GET /api/health: one implementation (doctorChecks) behind doctor and the API,
// no store access on the health path, a 60-second limit with one shared in-flight run, and egress-scanned messages.

import { afterEach, describe, expect, it, vi } from "vitest";
import { type Check, checkLine, checkStatus, checksExitCode, doctor, doctorChecks } from "../src/setup.js";
import { buildStatsStore } from "../src/compose.js";
import { withPlugin } from "../src/plugins.js";
import { reportRows } from "../src/ui/health.js";
import { get, setupDoctor, uiFor } from "./helpers/git-fixture.js";

afterEach(() => {  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("health: one implementation behind doctor and the page", () => {
  it("GET /api/health returns doctorChecks' checks, in order, with the same results and messages", async () => {
    const { loaded } = await setupDoctor();
    const expected = await doctorChecks(loaded);
    // The fixture covers all three results.
    expect(new Set(expected.map(checkStatus))).toEqual(new Set(["ok", "warn", "fail"]));

    const { port } = await uiFor(loaded);
    const res = await get(port, "/api/health");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    const report = JSON.parse(res.body) as { checked_at: string; checks: { status: string; msg: string; detail?: string }[] };
    expect(Number.isNaN(Date.parse(report.checked_at))).toBe(false);
    expect(report.checks).toEqual(reportRows(expected));
    // Every doctor line is still in the report, in order: as the row's text, or behind its Details (of the labels, the missing ones).
    const raw = report.checks.flatMap((c) => (c.detail ?? c.msg).split("\n"));
    expect(raw).toEqual(expected.filter((c) => !(c.label && c.ok)).flatMap((c) => (c.plain !== undefined && c.fix !== undefined ? [c.msg, c.fix] : [c.msg])));
  });

  it("the report says each changed check in plain words, with no file path outside Details (design 09-health, 2026-11-20)", async () => {
    const { loaded } = await setupDoctor();
    const { port } = await uiFor(loaded);
    const { checks } = JSON.parse((await get(port, "/api/health")).body) as { checks: { status: string; msg: string; detail?: string }[] };
    const secretRow = checks.find((c) => c.msg === "Your secret file is private")!;
    expect(secretRow).toMatchObject({ status: "ok", detail: expect.stringContaining(`secret file at ${loaded.secretsFile} is private`) });
    // Eight of the nine status labels are missing in the fixture: one warn row, the names behind Details.
    const labels = checks.filter((c) => c.msg.startsWith("GitHub labels:"));
    expect(labels).toEqual([{ status: "warn", msg: "GitHub labels: 8 missing (run: npm run setup)", detail: expect.stringContaining('status label "sf: incomplete" exists') }]);
    expect(checks.some((c) => c.msg.startsWith("status label"))).toBe(false);
    expect(checks.find((c) => c.msg.startsWith("Config file:"))!.msg).toBe("Config file: the repository's own");
    for (const c of checks) expect(c.msg).not.toMatch(/(^|[\s(])~?\/[\w.-]+\//);
  });

  it("reportRows: all labels present is one ok row; a non-private secret file names no path; any other path goes behind Details", () => {
    const label = (name: string, ok: boolean): Check => ({ ok, msg: `status label "${name}" exists`, label: name, ...(!ok && { warn: true }) });
    const rows = reportRows([
      { ok: true, msg: "first" },
      label("sf: a", true),
      { ok: false, msg: "secret file at /home/u/.env is private (mode 644; run: chmod 600 /home/u/.env)", plain: "Your secret file can be read by other users; the fix is in Details" },
      label("sf: b", true),
      { ok: true, msg: "toolchain cache /home/u/.gradle exists (read-only for agents)" },
    ]);
    expect(rows).toEqual([
      { status: "ok", msg: "first" },
      { status: "ok", msg: "GitHub labels: all present", detail: 'status label "sf: a" exists\nstatus label "sf: b" exists' },
      { status: "fail", msg: "Your secret file can be read by other users; the fix is in Details", detail: "secret file at /home/u/.env is private (mode 644; run: chmod 600 /home/u/.env)" },
      { status: "ok", msg: "toolchain cache (path in Details) exists (read-only for agents)", detail: "toolchain cache /home/u/.gradle exists (read-only for agents)" },
    ]);
    expect(reportRows([label("sf: a", false), label("sf: b", true)])).toEqual([
      { status: "warn", msg: "GitHub labels: 1 missing (run: npm run setup)", detail: 'status label "sf: a" exists' },
    ]);
  });

  it("doctor and the health API show each per-project setting's effective value and source layer (design 2026-11-01)", async () => {
    const { loaded } = await setupDoctor();
    const { owner, name } = loaded.config.repo;
    const lines = (await doctorChecks(loaded)).filter((c) => c.msg.startsWith("setting for ")).map(checkLine);
    expect(lines).toContain(`ok    setting for ${owner}/${name}: max_attempts = 3 (defaults)`);
    expect(lines).toContain(`ok    setting for ${owner}/${name}: budgets = no limits (built-in)`);
    expect(lines).toHaveLength(5);

    const { port } = await uiFor(loaded);
    const health = JSON.parse((await get(port, "/api/health")).body) as { checks: { msg: string }[] };
    const msgs = health.checks.map((c) => c.msg);
    expect(msgs).toContain(`setting for ${owner}/${name}: max_attempts = 3 (defaults)`);
    expect(msgs).toContain(`setting for ${owner}/${name}: max_diff_lines = 5000 (defaults)`);
  });

  it("doctor prints one line per check in the same format, and exits 1 only on FAIL", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { loaded } = await setupDoctor();
    const checks = await doctorChecks(loaded);
    log.mockClear();
    const code = await doctor(loaded, buildStatsStore);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual(checks.map(checkLine));
    expect(code).toBe(1); // claude CLI not found

    expect(checkLine({ ok: true, msg: "a" })).toBe("ok    a");
    expect(checkLine({ ok: false, msg: "b", warn: true })).toBe("warn  b");
    expect(checkLine({ ok: false, msg: "c" })).toBe("FAIL  c");
    expect(checksExitCode([{ ok: true, msg: "a" }, { ok: false, msg: "b", warn: true }])).toBe(0);
    expect(checksExitCode([{ ok: true, msg: "a" }, { ok: false, msg: "c" }])).toBe(1);
    expect(checksExitCode([])).toBe(0);
  });

  it("a failing check shows as fail in the API", async () => {
    const { loaded } = await setupDoctor({ labels: [] });
    const { port } = await uiFor(loaded);
    const report = JSON.parse((await get(port, "/api/health")).body) as { checks: { status: string; msg: string }[] };
    expect(report.checks).toContainEqual({ status: "fail", msg: 'label "factory" exists (run: npm run setup)' });
  });

  it("opening the API makes no model call", async () => {
    const { loaded } = await setupDoctor();
    let calls = 0;
    const registry = withPlugin(loaded.registry, "llm", "counting", () => {
      calls++;
      throw new Error("no model call on the health path");
    });
    const { port } = await uiFor({ ...loaded, registry, plugins: { ...loaded.plugins, llm: "counting" } });
    await get(port, "/api/health");
    expect(calls).toBe(0);
  });
});
