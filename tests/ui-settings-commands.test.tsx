// @vitest-environment jsdom
/// <reference lib="dom" />
import { cleanup, render } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, expect, it } from "vitest";
import { settings } from "../web/src/i18n/en/settings.js";

// The "Buttons on item pages" section of Settings > Advanced (design 09-dashboard-settings): what is off and where to
// turn it on, or who the buttons act for. Loaded by a specifier the node typecheck skips, as in ui-settings-page.test.tsx.
const MODULE = "../web/src/views/settings/advanced.js";
const { PageCommands } = (await import(/* @vite-ignore */ MODULE)) as {
  PageCommands: FunctionComponent<{ actor: string | null | undefined; source: "config" | "environment" | null }>;
};

afterEach(cleanup);

it("with no actor, names the buttons that are off and the key and file that turn them on, with no Details", () => {
  const { container } = render(createElement(PageCommands, { actor: null, source: null }));
  expect(container.textContent).toContain("Approve, retry and other buttons on item pages are turned off.");
  expect(container.textContent).toContain("Set that in ui.user_id in factory.config.json.");
  expect([...container.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["ui.user_id", "factory.config.json"]);
  expect(container.querySelector("details")).toBeNull();
});

it.each([
  ["config", "in the config file"],
  ["environment", "from this computer's login"],
] as const)("with an actor set by %s, its ID and source are only inside a closed Details", (source, words) => {
  const { container } = render(createElement(PageCommands, { actor: "local:me@example.com", source }));
  const details = container.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")!.textContent).toBe("Details");
  expect(details.textContent).toContain(`User ID local:me@example.com, set ${words}.`);
  details.remove();
  expect(container.textContent).toBe("Buttons on item pagesButtons on item pages act for you.");
});

it("says nothing about the buttons until the session is read", () => {
  const { container } = render(createElement(PageCommands, { actor: undefined, source: null }));
  expect(container.textContent).toBe("Buttons on item pages");
});

it("no Settings text says loopback or act as", () => {
  for (const [key, text] of Object.entries(settings)) expect(text, key).not.toMatch(/loopback|act as/i);
});
