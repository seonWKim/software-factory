// The folder picker (docs/design/09-desktop-app.md): the dashboard's "Choose folder…" asks the main process over one
// ipcMain channel; the module opens the native folder picker for the dashboard's own page only and returns the first
// chosen path or null. Electron's ipcMain and dialog are fakes: nothing here starts Electron.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FOLDER_PICKER, createFolderPicker } from "../../desktop/electron/macos/folder-picker.js";
import { MockIpcMain } from "./fakes.js";

const ORIGIN = "http://127.0.0.1:4310";
const MACOS = join(import.meta.dirname, "..", "..", "desktop", "electron", "macos");

function harness(answer: { canceled: boolean; filePaths: string[] }) {
  const ipcMain = new MockIpcMain();
  const calls: unknown[][] = [];
  const dialog = { showOpenDialog: async (...args: unknown[]) => (calls.push(args), answer) };
  createFolderPicker({ ipcMain, dialog, origin: ORIGIN });
  // Electron's invoke event names the sending frame; its URL is what the picker checks.
  const ask = (url: string | null) => {
    const event = { sender: {}, senderFrame: url === null ? null : { url } };
    return Promise.resolve(ipcMain.handlers.get(FOLDER_PICKER)!(event));
  };
  return { ipcMain, calls, ask };
}

describe("folder picker", () => {
  it("registers the one bridge channel", () => {
    const { ipcMain } = harness({ canceled: true, filePaths: [] });
    expect([...ipcMain.handlers.keys()]).toEqual([FOLDER_PICKER]);
  });

  it("opens the native folder picker for the dashboard's page and returns the first chosen path", async () => {
    const h = harness({ canceled: false, filePaths: ["/Users/o/notes", "/Users/o/other"] });
    expect(await h.ask(`${ORIGIN}/app/settings`)).toBe("/Users/o/notes");
    expect(h.calls).toEqual([[{ properties: ["openDirectory"] }]]);
  });

  it("returns null on Cancel", async () => {
    const h = harness({ canceled: true, filePaths: [] });
    expect(await h.ask(`${ORIGIN}/app/settings`)).toBeNull();
    expect(h.calls.length).toBeGreaterThan(0);
  });

  it("returns null and opens no dialog for any other sender", async () => {
    const h = harness({ canceled: false, filePaths: ["/Users/o/notes"] });
    for (const url of ["https://example.com/app/", "http://127.0.0.1:4311/app/", "http://localhost:4310/app/", "file:///app/quick-add.html", "", "not a url", null]) {
      expect(await h.ask(url), String(url)).toBeNull();
    }
    expect(h.calls).toEqual([]);
  });

  it("does nothing else: no other Electron API, no file access", () => {
    const src = readFileSync(join(MACOS, "folder-picker.js"), "utf8");
    expect(src).not.toMatch(/\bimport\b|require\(/);
    expect([...src.matchAll(/dialog\.(\w+)/g)].map((m) => m[1])).toEqual(["showOpenDialog"]);
  });

  it("main.js wires it with the dashboard's origin", () => {
    const main = readFileSync(join(MACOS, "main.js"), "utf8");
    expect(main).toMatch(/import \{ createFolderPicker \} from "\.\/folder-picker\.js"/);
    expect(main).toMatch(/createFolderPicker\(\{ ipcMain, dialog, origin: new URL\(dashboardUrl\(config\.ui_port\)\)\.origin \}\)/);
  });
});
