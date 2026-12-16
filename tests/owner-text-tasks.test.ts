// @vitest-environment jsdom
// Owner text on /app/tasks (issue #758): the alarms in words, and the More menu's Factory version label. Setup: owner-text-fixtures.ts.
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { internalNames, mount, visibleText } from "./owner-text-fixtures.js";

describe("owner text on /app/tasks (issue #758)", () => {
  it("/app/tasks shows no internal name, and the alarm says how the last run failed in words", async () => {
    history.replaceState(null, "", "/app/tasks");
    const { container } = mount();
    const needs = await screen.findByRole("region", { name: "Needs you" });
    const alarms = await within(needs).findAllByText(/^Alarm:/);
    expect(alarms.map((a) => a.textContent)).toEqual([
      "Alarm: 4 agent runs in a row used no tokens: the last one failed (the worker hit an unexpected error)",
      "Alarm: 3 runs on several items failed the same way (the worker hit an unexpected error): boom in the worker",
    ]);
    for (const a of alarms) expect(internalNames(a.textContent ?? "")).toEqual([]);
    expect(internalNames(visibleText(container))).toEqual([]);
  });

  it("the More menu labels the commit hash Factory version, with a tooltip", async () => {
    history.replaceState(null, "", "/app/tasks");
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "More" }));
    const rev = await screen.findByTestId("factory-rev");
    const label = screen.getByText("Factory version");
    // One line since owner review #87: the label is for screen readers beside the hash, the tooltip on the line.
    expect(label.parentElement).toBe(rev.parentElement);
    expect(rev.closest("[title]")?.getAttribute("title")).toContain("Factory version");
  });
});
