// @vitest-environment jsdom
// Owner text on /app/items (issue #758): the failed item's reason in plain words. Setup: owner-text-fixtures.ts.
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { internalNames, mount, visibleText } from "./owner-text-fixtures.js";

describe("owner text on /app/items (issue #758)", () => {
  it("/app/items shows the failed item's reason in plain words and no internal name", async () => {
    history.replaceState(null, "", "/app/items");
    const { container } = mount();
    const reason = await screen.findByText(/^Triage failed twice the same way/);
    expect(reason.closest("[data-why]")!.textContent).toBe("Triage failed twice the same way. Decide what happens next. Alarm: 4 agent runs in a row used no tokens");
    expect(internalNames(visibleText(container))).toEqual([]);
  });
});
