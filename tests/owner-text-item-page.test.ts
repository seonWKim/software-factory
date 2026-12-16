// @vitest-environment jsdom
// Owner text on the failed item's page (issue #758): the Runs table, the thread and the timeline. Setup: owner-text-fixtures.ts.
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { failed, internalNames, mount, RUN, visibleText } from "./owner-text-fixtures.js";

describe("owner text on the failed item page (issue #758)", () => {
  it("the failed item's page shows no internal name; codes and full run IDs are in code under Details", async () => {
    history.replaceState(null, "", `/app/items/${failed.id}`);
    const { container } = mount();
    const table = await screen.findByRole("table", { name: "Runs" });
    await screen.findByRole("heading", { level: 1, name: "Add the export button" });
    expect(internalNames(visibleText(container))).toEqual([]);
    // The Runs table: the row's title is the step and its attempt; no run ID, short or full, is row text (Copy ID in
    // its ⋯ menu copies it, design 09-dashboard-item).
    const run = table.querySelector<HTMLElement>(`tr[data-run="${RUN}"]`)!;
    expect(run.querySelector<HTMLElement>("[data-cell-title]")!.textContent).toMatch(/^\w+ #\d+$/);
    expect(run.textContent).not.toContain("f726027e");
    // The thread names the message's kind in words.
    const thread = screen.getByRole("list", { name: "Thread" });
    expect(within(thread).getByText("Run failed")).toBeTruthy();
    // The factory's run-failed comment names the failure in words; its error code is code under Details.
    const body = thread.querySelector<HTMLElement>("[data-raw]")!;
    body.querySelectorAll("[data-raw]").forEach((n) => n.removeAttribute("data-raw"));
    expect(visibleText(body)).toContain("the worker hit an unexpected error");
    expect(internalNames(visibleText(body))).toEqual([]);
    expect([...body.querySelectorAll("details code")].map((c) => c.textContent)).toContain("exception");
    // The timeline's sentence for the repeated failure, its fields in code under Details.
    expect(screen.getByText("Failed twice the same way, so it needs you")).toBeTruthy();
    expect([...container.querySelectorAll("details code")].map((c) => c.textContent)).toContain("blocked_reason: – → repeated_failure");
  });
});
