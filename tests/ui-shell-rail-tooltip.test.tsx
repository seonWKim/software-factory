// @vitest-environment jsdom
// @ts-nocheck -- same reason as tests/data-page.test.tsx: tsconfig.test.json has no DOM and no JSX.
// The rail's tooltips in a window under 432px tall (27rem), where the icons scroll: a scroller clips what sticks out of
// it, so the scroller is wider than the rail and the aside itself never scrolls.

import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { installShellFixtures, mount } from "./ui-shell-fixtures.js";

installShellFixtures();

const SHORT = "[@media(height<27rem)]:";

describe("the rail in a short window", () => {
  it("scrolls in a box as wide as icon plus tooltip, holding every tooltip, and the aside clips nothing", () => {
    mount();
    const rail = screen.getByRole("complementary", { name: "Sidebar" });
    const scroller = rail.closest("[data-rail-scroll]")!;
    const classes = (el: Element) => el.className.split(/\s+/);
    expect(classes(rail).some((c) => c.includes("overflow"))).toBe(false);
    expect(classes(rail.parentElement!.parentElement!).some((c) => c.includes("overflow"))).toBe(false);
    expect(classes(scroller)).toContain(`${SHORT}overflow-y-auto`);
    expect(classes(scroller)).toContain(`${SHORT}w-72`); // 18rem: the 3.5rem rail and a max-w-56 tooltip with its padding
    expect(classes(scroller)).toContain(`${SHORT}pointer-events-none`); // the empty part lets the page be clicked
    for (const link of within(rail).getAllByRole("link")) expect(scroller.contains(link)).toBe(true);
  });
});
