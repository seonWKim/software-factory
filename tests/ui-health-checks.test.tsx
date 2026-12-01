// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
// Only modules with no store behind them: under jsdom on Node 22, node:sqlite (which src/setup.ts reaches) cannot load.
import { SANDBOX_LINES } from "../src/impl/runner/os-sandbox.js";
import { type Check, credentialPlain, sandboxChecks } from "../src/core/health-check.js";
import { reportRows } from "../src/ui/health.js";
import { FILE_PATH, RESET, SLOW, health, renderHealth, show, useHealthFetch, visibleText } from "./ui-health-helpers.js";

useHealthFetch();

describe("Health page: before the server's first health run ends", () => {
  it("pending: keeps the Health checks placeholder and reads again until the stored report arrives", async () => {
    health.healthBody = { checked_at: null, checks: [], pending: true };
    history.replaceState(null, "", "/app/health");
    renderHealth();
    await waitFor(() => expect(screen.getByLabelText("Health checks").getAttribute("aria-busy")).toBe("true"));
    health.healthBody = { checked_at: RESET, checks: [{ status: "ok", msg: "fine" }], pending: false };
    await screen.findByRole("tablist", { name: "Health sections" }, SLOW);
  });
});

describe("Health page: the Checks card", () => {
  const AGO = new Date(Date.now() - 5 * 60_000).toISOString();

  it("all ok: 'All N checks pass · 5m ago', the rows folded with no second count", async () => {
    health.healthBody = { checked_at: AGO, checks: [
      { status: "ok", msg: "Your secret file is private", detail: "secret file at /home/u/.env is private (mode 600)" },
      { status: "ok", msg: "GitHub labels: all present", detail: 'status label "sf: triaging" exists' },
      { status: "ok", msg: "GitHub: 2,566 of 5,000 requests left this hour", detail: "GitHub: 2566/5000 left, resets 12:50, synced by replica host:42" },
    ] };
    await show();
    const card = await screen.findByRole("region", { name: "All 3 checks pass · 5m ago" }, SLOW);
    const folded = within(card).getByTestId("ok-checks") as HTMLDetailsElement;
    expect(folded.open).toBe(false);
    expect(folded.querySelector("summary")!.textContent).toBe("Show the checks");
    // The count is said once: in the title.
    expect(card.textContent!.match(/\b3\b/g)).toHaveLength(1);
    // Each row: its status, then its sentence; the raw text only behind its Details.
    const rows = [...folded.querySelectorAll("li")].map((li) => visibleText(li));
    expect(rows).toEqual(["OKYour secret file is private", "OKGitHub labels: all present", "OKGitHub: 2,566 of 5,000 requests left this hour"]);
    expect(visibleText(card)).not.toMatch(FILE_PATH);
    expect(visibleText(card)).not.toContain("host:42");
    expect([...card.querySelectorAll("[data-raw]")].map((d) => d.textContent).join("\n")).toContain("/home/u/.env");
  });

  it("a fail or warn: the title says how many need attention, and those rows come first", async () => {
    health.healthBody = { checked_at: AGO, checks: [
      { status: "ok", msg: "fine" },
      { status: "warn", msg: "GitHub labels: 2 missing (run: npm run setup)", detail: 'status label "sf: done" exists (run: npm run setup)' },
      { status: "fail", msg: "Your secret file can be read by other users; the fix is in Details", detail: "secret file at /home/u/.env is private (mode 644; run: chmod 600 /home/u/.env)" },
    ] };
    await show();
    const card = await screen.findByRole("region", { name: "2 checks need attention · 5m ago" }, SLOW);
    const firstRows = [...card.querySelectorAll("ul")[0]!.children].map((li) => visibleText(li as HTMLElement));
    expect(firstRows[0]).toContain("Your secret file can be read by other users");
    expect(firstRows[1]).toContain("GitHub labels: 2 missing (run: npm run setup)");
    expect(within(card).getByTestId("ok-checks").querySelector("summary")!.textContent).toBe("1 ok");
    expect(visibleText(card)).not.toMatch(FILE_PATH);
  });
});

// No model credential and no bubblewrap or socat (design 09-health, 2026-11-23): the report the server builds from those
// checks shows each in plain words, the three sandbox lines as one row, and the credential row opens the dialog.
describe("Health page: the model credential and sandbox checks", () => {
  const WHY = "Claude Code's sandbox is off on this host: sandbox is enabled but dependencies are missing: bubblewrap (bwrap) not installed, socat not installed · install missing tools (e.g. apt install bubblewrap socat) or see https://code.claude.com/docs/en/sandboxing";

  it("the visible Checks text names no variable, command or URL; the raw lines are behind Details; Add model credential opens the dialog", async () => {
    // doctor's credential line with its Health fields (tests/health-plain-words.test.ts checks secretChecks gives exactly this).
    const credential: Check = { ok: false, msg: "model credential missing: one of CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY (run: npm run setup)", ...credentialPlain(false) };
    const checks = [
      credential,
      ...sandboxChecks(SANDBOX_LINES.map((line) => ({ line, enforced: false, why: WHY }))),
    ];
    health.healthBody = { checked_at: RESET, checks: reportRows(checks) };
    await show();
    const card = await screen.findByRole("region", { name: /2 checks need attention/ }, SLOW);
    const text = visibleText(card);
    expect(text).toContain("Auto mode is off: this computer has no OS sandbox. Details: how to install it");
    for (const re of [/[A-Z]+_[A-Z_]+/, /npm run|apt install/, /https?:\/\//]) expect(text).not.toMatch(re);
    const raw = [...card.querySelectorAll("[data-raw]")].map((d) => d.textContent).join("\n");
    for (const c of checks) expect(raw).toContain(c.msg);

    fireEvent.click(within(card).getByRole("button", { name: "Add model credential" }));
    expect(await screen.findByRole("dialog", { name: "Add a model credential" }, SLOW)).toBeTruthy();
  });
});
