// @vitest-environment jsdom
// @ts-nocheck -- tsconfig.test.json has no DOM or JSX; like the other ui tests this file typechecks under the web config.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CustomizeGroups } from "../web/src/shell/customize-groups.js";
import { REDIRECTS } from "../web/src/page-redirects.js";
import { redirectFor, routeFor } from "../web/src/pages.js";
import { SUB_TITLE } from "../web/src/components/ui/card.js";

afterEach(cleanup);

const GROUPS = {
  Agent: [["Models", "/app/plugins?tab=models"], ["Skills", "/app/plugins?tab=skills"], ["MCP", "/app/plugins?tab=mcp"], ["Tools", "/app/plugins?tab=tools"], ["Plugins", "/app/plugins"]],
  "Knowledge and rules": [["Contexts", "/app/settings?tab=integrations#contexts"], ["Rules", "/app/rules"]],
  Automation: [["Schedules", "/app/calendar?tab=schedules"], ["Checks", "/app/health?tab=checks"]],
};

describe("Customize's groups", () => {
  it("shows three h3 headings in SUB_TITLE, in sentence case, in order", () => {
    render(<CustomizeGroups />);
    const heads = screen.getAllByRole("heading", { level: 3 });
    expect(heads.map((h) => h.textContent)).toEqual(Object.keys(GROUPS));
    for (const h of heads) for (const c of SUB_TITLE.split(" ")) expect(h.className).toContain(c);
  });

  for (const [heading, rows] of Object.entries(GROUPS)) {
    it(`${heading}: each row links to its page or tab`, () => {
      render(<CustomizeGroups />);
      const group = within(screen.getByRole("heading", { name: heading }).closest("section"));
      expect(group.getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual(rows);
    });
  }

  it("marks the open row", () => {
    render(<CustomizeGroups current="rules" />);
    expect(screen.getByRole("link", { name: "Rules" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getAllByRole("link").filter((a) => a.getAttribute("aria-current") === "page")).toHaveLength(1);
  });
});

describe("old paths", () => {
  it("every REDIRECTS key still resolves to its target page", () => {
    for (const [from, to] of Object.entries(REDIRECTS)) {
      const target = redirectFor(`/app/${from}`);
      expect(target, from).toBe(`/app/${to}`);
      expect(routeFor(`/app/${from}`).page.path, from).toBe(routeFor(target).page.path);
    }
  });
});
