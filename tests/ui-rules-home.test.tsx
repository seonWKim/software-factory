// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { rules } from "../web/src/i18n/en/rules.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AT, card, h1s, HOMES, off, reset, s, sent, show, SLOW, teardown, TOKEN } from "./ui-rules-fixtures.js";

beforeEach(reset);
afterEach(teardown);

// The Rules page tests with the ledger off: the agents home picker, Turn on and its refusal. The shared stub is in tests/ui-rules-fixtures.ts.

describe("Rules page", () => {
  const check = () => document.querySelector<HTMLElement>("[data-home-check]")!;

  it("ledger off, home found: the picker shows the home in use and its check, and one primary Turn on is the only button", async () => {
    s.current = off();
    await show();
    const turnOn = await screen.findByRole("button", { name: "Turn on" }, SLOW);
    expect(screen.getAllByRole("button")).toEqual([turnOn]);
    expect(turnOn.className).toContain("bg-accent"); // the primary variant
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(check().textContent).toContain("Rules need two helper programs on this computer. They are ready.");
    // The path is not in the page until Details is opened.
    expect(document.body.textContent).not.toMatch(/~\/\.agents|\.agents|Agents home/);
    fireEvent.click(within(check()).getByText("Details"));
    expect(check().textContent).toContain("The rules tools are ready in /Users/me/.agents.");
    expect(screen.queryByRole("textbox")).toBeNull();
    // The page's own header is the one "Rules"; the page adds no second h1 and no step list.
    expect(h1s()).toEqual(["Rules"]);
    expect(document.querySelector("ol")).toBeNull();
    // The page asks for the read width through its PageHeader and sets no max-w-* column of its own.
    expect(document.querySelector('header[data-page-width="read"]')).not.toBeNull();
    expect(document.querySelector('[class*="max-w-5xl"]')).toBeNull();
  });

  it("the picker shows the home in use only: no radio, the path and the missing file only inside Details", async () => {
    s.current = off({ home: { path: "/Users/me/agents", missing: "bin/evolve", homes: HOMES }, turn_on: null });
    await show();
    await waitFor(() => expect(check()).not.toBeNull(), SLOW);
    expect(screen.queryByRole("radio")).toBeNull();
    expect(check().textContent).toContain("They are missing: how to set them up.");
    expect(check().textContent).not.toMatch(/\/Users\/me|bin\/evolve|not this one/);
    fireEvent.click(within(check()).getByText("Details"));
    expect(check().textContent).toContain("The rules tools are missing or cannot run in /Users/me/agents.");
    expect(check().textContent).toContain("Missing: bin/evolve");
    expect(s.posts).toEqual([]);
    expect(screen.queryAllByRole("button", { name: "Turn on" })).toEqual([]);
  });

  it("the picker's dead strings are gone from the dictionary", () => {
    for (const k of ["rules.homePick", "rules.homePickHelp", "rules.homeInUse", "rules.homeNotUsed"]) expect(k in rules).toBe(false);
  });

  it("Turn on writes the integrations entry through POST /api/v1/settings, then loads the rules with no reload", async () => {
    s.current = off();
    s.answer = { status: 200, body: { ok: true, lines: ["integrations = {\"tacit\":\"agents-home\"}"] } };
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }, SLOW));
    await waitFor(() => expect(s.posts).toHaveLength(1));
    expect(s.posts[0]!.url).toBe("/api/v1/settings");
    expect(new Headers(s.posts[0]!.init.headers).get("x-csrf-token")).toBe(TOKEN);
    expect(sent()).toEqual([{ action: "set", key: "integrations", value: '{"tacit":"agents-home"}' }]);
    await screen.findByRole("region", { name: "Waiting for you" }, SLOW);
    expect(card("C-012")).not.toBeNull();
  });

  it("a refused Turn on shows the refusal and stays off", async () => {
    s.current = off();
    s.answer = { status: 422, body: { error: "refused: integrations changes only by the owner" } };
    await show();
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }, SLOW));
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toContain("only by the owner");
    expect(screen.queryByRole("region", { name: "Waiting for you" })).toBeNull();
  });

  it("ledger off, home not found: names the missing file, with no path field and no Turn on, and tells nobody where to put the CLIs", async () => {
    s.current = off({ home: { path: "/Users/me/.agents", missing: "bin/evolve", homes: [{ path: "/Users/me/.agents", missing: "bin/evolve" }] }, turn_on: null });
    await show();
    await waitFor(() => expect(document.querySelector("[data-home]")).not.toBeNull(), SLOW);
    const text = document.querySelector("[data-home]")!.textContent!;
    expect(text).toContain("They are missing: how to set them up.");
    expect(text).not.toMatch(/\bput\b/i);
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(h1s()).toEqual(["Rules"]);
  });

  it("ledger off, tools missing, turn_on null: one plain sentence, one setup link, raw names only under Details", async () => {
    const missing = { path: "/Users/me/.agents", missing: "bin/tacit", homes: [{ path: "/Users/me/.agents", missing: "bin/tacit" }] };
    const url = "https://github.com/o/r/blob/main/docs/plugins/tacit-ledger.md";
    s.current = off({ home: missing, turn_on: null, setup_url: url });
    await show();
    const link = await screen.findByRole("link", { name: "How to set up rules" }, SLOW);
    expect(link.getAttribute("href")).toBe(url);
    expect(screen.getAllByRole("link", { name: "How to set up rules" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
    // Visible text outside every Details disclosure: no env name, no ALL_CAPS word, no file name.
    const clone = document.body.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("details").forEach((d) => d.remove());
    const visible = clone.textContent ?? "";
    expect(visible).toContain("Rules turn your corrections into guidance that every agent follows. The rules tools are not set up on this computer");
    expect(visible).not.toContain("AGENTS_HOME");
    expect(visible).not.toMatch(/[A-Z][A-Z0-9_]{3,}/);
    expect(visible).not.toMatch(/bin\/(tacit|evolve)/);
    expect(visible).toContain("They are missing: how to set them up.");
    expect(document.body.textContent).not.toContain("Missing: bin/tacit"); // lazy: not in the page until opened
    fireEvent.click(within(check()).getByText("Details"));
    expect(check().textContent).toContain("Missing: bin/tacit");
  });

  it("with the rules home off, the Turn on empty state comes before Auto-approve", async () => {
    s.current = off();
    s.standing = { as_of: AT, csrf_token: TOKEN, rules: [], proposals: [{ id: "sp_1", rule: "spec-t1", run_length: 3, threshold: 3, created_at: AT }] };
    await show();
    const turnOn = await screen.findByRole("button", { name: "Turn on" }, SLOW);
    const approvals = await screen.findByRole("region", { name: "Auto-approve" }, SLOW);
    expect(turnOn.compareDocumentPosition(approvals) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("Improve report")).toBeNull();
  });

  it("ledger off for a user who is not the owner: the reason, and no Turn on", async () => {
    s.current = off({ judge: "Only the owner turns the ledger on; you are local:alice.", csrf_token: null, turn_on: null });
    await show();
    expect((await screen.findByRole("alert", {}, SLOW)).textContent).toContain("Only the owner");
    expect(screen.queryAllByRole("button")).toEqual([]);
  });
});
