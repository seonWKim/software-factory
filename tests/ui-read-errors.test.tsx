// @vitest-environment jsdom
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type FunctionComponent, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsView } from "../web/src/api.js";

// A failed read in the Add model credential and Turn on dialogs (design 09-dashboard-components, failed reads): the
// server's `error` text, or "Something went wrong. Try again." when the body has none, with the route and status only
// under Details. tsconfig.test.json checks this file without JSX, so the views load by a specifier the node check skips.
const CREDENTIAL_MODULE = "../web/src/views/model-credential-dialog.js";
const TAB_MODULE = "../web/src/views/settings/integrations.js";
const { ModelCredentialDialog } = (await import(/* @vite-ignore */ CREDENTIAL_MODULE)) as { ModelCredentialDialog: FunctionComponent<{ onClose: () => void }> };
const { IntegrationsTab } = (await import(/* @vite-ignore */ TAB_MODULE)) as { IntegrationsTab: FunctionComponent<{ view: SettingsView }> };

const SLOW = { timeout: 5_000 };
const FORBIDDEN = /\/api\/|HTTP \d{3}/;
/** The refused read's answer: a 500 with the server's `error`, or a 500 with no body. */
let failed: Response;

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = new URL(url, "http://127.0.0.1").pathname;
    if (path === "/api/v1/model-credential" || path === "/api/v1/rules") return failed;
    if (path === "/api/v1/calendar") return new Response(JSON.stringify({ plugins: [] }), { status: 200 });
    return new Response(JSON.stringify({ error: "Not found." }), { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const settings = {
  csrf_token: "tok_settings",
  keys: [{ key: "integrations", value: null }],
  integrations: [{ kind: "tacit", interface: "TacitLedger", plugin: "none", source: "config", configured: "none" }],
} as unknown as SettingsView;

const dialogs: [string, () => Promise<HTMLElement>, string][] = [
  ["Add model credential", async () => {
    render(createElement(QueryClientProvider, { client: client() }, createElement(ModelCredentialDialog, { onClose: () => {} })));
    return screen.findByRole("dialog", { name: "Add a model credential" }, SLOW);
  }, "/api/v1/model-credential"],
  ["Turn on", async () => {
    render(createElement(QueryClientProvider, { client: client() }, createElement(IntegrationsTab, { view: settings })));
    fireEvent.click(screen.getByRole("switch", { name: "Integration: TacitLedger" }));
    return screen.findByRole("dialog", { name: "Turn on TacitLedger?" }, SLOW);
  }, "/api/v1/rules"],
];

/** The dialog's text with every Details disclosure taken out. */
const visible = (el: HTMLElement) => {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("details").forEach((d) => d.remove());
  return copy.textContent ?? "";
};

describe.each(dialogs)("the %s dialog on a failed read", (_name, open, route) => {
  it("shows the server's error text, with the status and text only under Details", async () => {
    failed = new Response(JSON.stringify({ error: "Store is busy." }), { status: 500 });
    const d = await open();
    const alert = await within(d).findByRole("alert", {}, SLOW);
    expect(alert.textContent).toContain("Store is busy.");
    expect(visible(d)).not.toMatch(FORBIDDEN);
    expect(within(alert).getByText("Details")).toBeTruthy();
  });

  it("shows the plain sentence for a body-less 500, with the route and status only under Details", async () => {
    failed = new Response(null, { status: 500 });
    const d = await open();
    const alert = await within(d).findByRole("alert", {}, SLOW);
    expect(alert.textContent).toContain("Something went wrong. Try again.");
    expect(visible(d)).not.toMatch(FORBIDDEN);
    expect(alert.querySelector("details")?.textContent).toContain(`500: ${route}`);
  });
});

describe("getPluginsImport on a failed read", () => {
  it("throws an HttpError that carries the server's error text, so ErrorNote shows it", async () => {
    const { getPluginsImport } = await import("../web/src/api/plugins.js");
    const { HttpError } = await import("../web/src/api/client.js");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Store is busy." }), { status: 500 })));
    const err = await getPluginsImport("tok").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 500, serverText: "Store is busy.", url: "/api/v1/plugins/import" });
  });
});
