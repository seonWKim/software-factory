// @vitest-environment jsdom
/// <reference lib="dom" />
import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { paintChoice } from "../web/src/theme.js";
import { App, wrap } from "./ui-chat-fake.js";

// See-through panels (design 09-dashboard-settings, Appearance): the top bar and the chat message box are `panel`s,
// solid `surface` unless the root has `data-see-through` and the browser supports backdrop-filter.

const css = readFileSync("web/src/index.css", "utf8");
/** The body of the first `@<at> <name> {` block of index.css, braces balanced. */
function atBlock(at: string, name: string): string {
  const start = css.indexOf(`@${at} ${name} {`);
  expect(start, `@${at} ${name}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(css.indexOf("{", start) + 1, i);
  }
  throw new Error("unbalanced");
}

afterEach(() => document.documentElement.removeAttribute("data-see-through"));

describe("see-through panels", () => {
  it("paintChoice sets data-see-through on the root only when see_through is on", () => {
    paintChoice({ mode: "light", theme: "gongbang", see_through: true });
    expect(document.documentElement.hasAttribute("data-see-through")).toBe(true);
    paintChoice({ mode: "light", theme: "gongbang", see_through: false });
    expect(document.documentElement.hasAttribute("data-see-through")).toBe(false);
  });

  it("a panel is solid surface; the frosted look applies only under data-see-through where backdrop-filter is supported", () => {
    const variant = atBlock("custom-variant", "see-through");
    expect(variant).toMatch(/@supports \(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\) \{\s*&:where\(\[data-see-through\] \*\) \{\s*@slot;/);
    const panel = atBlock("utility", "panel");
    const [solid, frosted] = [panel.slice(0, panel.indexOf("@variant see-through")), panel.slice(panel.indexOf("@variant see-through"))];
    expect(solid.trim()).toBe("background-color: var(--surface);");
    expect(frosted).toMatch(/backdrop-filter: blur/);
    expect(frosted).toMatch(/color-mix\(in srgb, var\(--surface\)/);
    // The blur is declared only there (with its -webkit- twin for Safari), never outside the variant.
    expect(css.match(/^\s*(?:-webkit-)?backdrop-filter:/gm)).toHaveLength(2);
    expect(frosted.match(/^\s*(?:-webkit-)?backdrop-filter:/gm)).toHaveLength(2);
  });

  it("the top bar and the chat message box are panels; the composer's page colour and fade go only with see-through", async () => {
    history.replaceState(null, "", "/app/chat");
    render(wrap(createElement(App)));
    const header = document.querySelector("header")!;
    expect(header.className.split(" ")).toEqual(expect.arrayContaining(["panel", "sticky", "top-0"]));
    const field = await screen.findByLabelText("Your message");
    const box = field.parentElement!;
    expect(box.className.split(" ")).toContain("panel");
    // The field is clear, so the box's panel colour is what shows.
    expect(field.className.split(" ")).toContain("bg-transparent!");
    const form = box.closest("form")!;
    expect(form.className.split(" ")).toEqual(expect.arrayContaining(["bg-bg", "see-through:bg-transparent", "see-through:before:hidden"]));
  });
});
