// @vitest-environment jsdom
/// <reference lib="dom" />
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { type FunctionComponent, createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";

// tsconfig.test.json checks the tests without JSX, so the component is built with createElement and its .tsx module
// is loaded by a specifier the node check skips.
const CHIP_MODULE = "../web/src/components/ui/chip.js";
const { Chip } = (await import(/* @vite-ignore */ CHIP_MODULE)) as {
  Chip: FunctionComponent<{ pressed: boolean; preview?: unknown; onClick?: () => void; disabled?: boolean; children?: unknown }>;
};

afterEach(cleanup);

describe("Chip (design-system/components.md)", () => {
  it("is a 32px pill button whose aria-pressed is its choice, with the shared focus ring and disabled look", () => {
    render(createElement(Chip, { pressed: false }, "Nord"));
    const chip = screen.getByRole("button", { name: "Nord" });
    expect(chip.getAttribute("type")).toBe("button");
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    for (const c of ["min-h-8", "rounded-pill", "border-border-strong", "focus-visible:outline-focus", "disabled:opacity-50"]) expect(chip.className).toContain(c);
  });

  it("pressed: the surface-2 fill and a 2px text-1 border, so the choice is not told by colour alone", () => {
    render(createElement(Chip, { pressed: true }, "Nord"));
    const chip = screen.getByRole("button", { name: "Nord" });
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    for (const c of ["bg-surface-2", "border-text-1", "ring-1", "ring-text-1"]) expect(chip.className.split(" ")).toContain(c);
  });

  it("draws its preview before the label, hidden from screen readers, and calls onClick unless disabled", () => {
    let clicks = 0;
    const preview = createElement("span", { "data-testid": "swatch" });
    const { rerender } = render(createElement(Chip, { pressed: false, preview, onClick: () => void clicks++ }, "Gruvbox"));
    const chip = screen.getByRole("button", { name: "Gruvbox" });
    const swatch = screen.getByTestId("swatch");
    expect(swatch.parentElement!.getAttribute("aria-hidden")).toBe("true");
    expect(chip.firstElementChild).toBe(swatch.parentElement);
    fireEvent.click(chip);
    expect(clicks).toBe(1);
    rerender(createElement(Chip, { pressed: false, preview, onClick: () => void clicks++, disabled: true }, "Gruvbox"));
    fireEvent.click(chip);
    expect(clicks).toBe(1);
  });

  it("has its section in components.md, and the theme chips use it", () => {
    expect(readFileSync("design-system/components.md", "utf8")).toMatch(/^## Chip\n/m);
    expect(readFileSync("web/src/views/settings/appearance.tsx", "utf8")).toMatch(/<Chip\b/);
  });
});
