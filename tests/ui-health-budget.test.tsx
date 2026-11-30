// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ISO, RESET, SLOW, budget, clock, health, overview, show, tabNames, useHealthFetch, visibleText } from "./helpers/classifier.js";

// The Health page's GitHub budget tab (design 09-dashboard-app, 2026-11-16): shown only while overview.github_budget
// is stored; it shows remaining of limit, the reset, the counted calls, a banner while waiting or low, and the token's
// days left when known. Its lines, and the Checks card, are in plain words (design 09-health, 2026-11-20): numbers
// grouped by thousands, times local, no ISO time or file path outside the Details disclosure.


useHealthFetch();

describe("Health page: GitHub budget tab", () => {
  it("with overview.github_budget present the Cost tab's GitHub budget section shows remaining of limit, reset, counted calls and github_token_days", async () => {
    health.current = overview({ github_budget: budget(), github_token_days: 12 });
    const list = await show();
    // Five tabs (design 09-health, 2026-11-24; Activity since 2026-11-27); the budget is a section of Cost, after Spend and Efficiency.
    expect(tabNames(list)).toEqual(["Overview", "Runs", "Cost", "Review", "Activity"]);
    fireEvent.click(within(list).getByRole("tab", { name: "Cost" }));
    const panel = await screen.findByRole("region", { name: "GitHub budget" }, SLOW);
    expect([...document.querySelectorAll("[data-health-section]")].map((e) => e.getAttribute("data-health-section"))).toEqual(["spend", "efficiency", "github"]);
    expect(panel.textContent).toContain(`812 of 5,000 GitHub requests left; resets at ${clock(RESET)}`);
    expect(panel.textContent).toContain("This factory made 37 of them since the last reset.");
    expect(panel.querySelector("[data-token-days]")!.textContent).toBe("GitHub token: 12 days left.");
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("hides the section when overview.github_budget is null; the old ?tab=github link still opens Cost", async () => {
    health.current = overview({ github_budget: null, github_token_days: null });
    const list = await show("github");
    expect(within(list).getByRole("tab", { name: "Cost" }).getAttribute("aria-selected")).toBe("true");
    // The overview has been read and rendered before the section is looked for.
    await waitFor(() => expect(health.overviewReads).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector("[data-health-section=spend]")).not.toBeNull();
    expect(document.querySelector("[data-health-section=github]")).toBeNull();
    expect(screen.queryByRole("region", { name: "GitHub budget" })).toBeNull();
  });

  it("waiting shows its banner with the wait reason; low shows its banner; no token check shows no token line", async () => {
    health.current = overview({ github_budget: budget({ state: "waiting", remaining: 0, wait_reason: `waiting for the GitHub rate-limit reset at ${RESET}` }), github_token_days: null });
    await show("github");
    const waiting = await screen.findByRole("region", { name: "GitHub budget" }, SLOW);
    expect(within(waiting).getByRole("alert").textContent).toBe(`No GitHub requests left until ${clock(RESET)}. GitHub reads and writes wait; local work goes on.`);
    // The stored reason, with its ISO time, is behind Details only.
    expect(waiting.querySelector("[data-raw]")!.textContent).toContain(`waiting for the GitHub rate-limit reset at ${RESET}`);
    expect(visibleText(waiting)).not.toMatch(ISO);
    expect(waiting.querySelector("[data-token-days]")).toBeNull();
    cleanup();
    health.current = overview({ github_budget: budget({ state: "low", remaining: 100 }), github_token_days: "unknown" });
    await show("github");
    const low = await screen.findByRole("region", { name: "GitHub budget" }, SLOW);
    expect(within(low).getByRole("alert").textContent).toContain("GitHub budget low");
    expect(low.querySelector("[data-token-days]")!.textContent).toBe("GitHub token: days left not checked yet.");
  });

  it("groups the numbers by thousands, says the share with no bracketed number, and keeps the replica and ISO reset behind Details", async () => {
    health.current = overview({ github_budget: budget({ remaining: 4844, counted: 1250, share_limit: 5000, budget_share: 1 }), github_token_days: null });
    await show("github");
    const panel = await screen.findByRole("region", { name: "GitHub budget" }, SLOW);
    const lines = [...panel.querySelectorAll("[data-github-budget] > p")].map((p) => p.textContent);
    expect(lines).toEqual([
      `4,844 of 5,000 GitHub requests left; resets at ${clock(RESET)}`,
      "This factory made 1,250 of them since the last reset.",
      "Your share: 5,000 requests.",
    ]);
    expect(visibleText(panel)).not.toMatch(ISO);
    expect(visibleText(panel)).not.toContain("host:42");
    expect(panel.querySelector("[data-raw]")!.textContent).toContain("host:42");
  });
});
