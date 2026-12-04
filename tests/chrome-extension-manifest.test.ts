// The Chrome extension's manifest (design 09-my-day): Manifest V3, plain files loaded unpacked with no build step, and
// the tabs, storage, alarms and scripting permissions plus the localhost host permission, every http and https host
// optional, and no static content script: the worker registers content.js only for opted-in hosts.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "..", "extension", "chrome");
const manifest = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8")) as Record<string, unknown>;

/** The relative files a script or page loads (ES imports, script src and stylesheet href). */
function loads(file: string): string[] {
  const text = readFileSync(join(DIR, file), "utf8");
  const pattern = file.endsWith(".html") ? /(?:src|href)="(\.?\/?[^":]+)"/g : /from "(\.\/[^"]+)"/g;
  return [...text.matchAll(pattern)].map((m) => m[1]!.replace(/^\.\//, ""));
}

describe("extension/chrome/manifest.json", () => {
  it("is Manifest V3 with a module service worker and a popup", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest).toMatchObject({ background: { service_worker: "background.js", type: "module" }, action: { default_popup: "popup.html" } });
    expect(typeof manifest.name).toBe("string");
    expect(manifest.version).toMatch(/^\d+(\.\d+){0,3}$/);
  });

  it("loads unpacked with no build step: every file it names, and every file those load, is there as plain JS, HTML or CSS", () => {
    const files = readdirSync(DIR).filter((f) => !f.startsWith("."));
    expect(files).not.toContain("package.json");
    expect(files.filter((f) => !/\.(js|html|css|json|md)$/.test(f))).toEqual([]);
    const seen = new Set<string>();
    const queue = ["background.js", "popup.html"];
    while (queue.length > 0) {
      const f = queue.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      expect(existsSync(join(DIR, f)), f).toBe(true);
      if (/\.(js|html)$/.test(f)) queue.push(...loads(f));
    }
    expect([...seen]).toEqual(expect.arrayContaining(["background.js", "sync.js", "filter.js", "popup.html", "popup.js", "popup.css"]));
    // The content script's files are registered by name at run time, not loaded by import: each is there, plain.
    const registered = [...readFileSync(join(DIR, "sync.js"), "utf8").matchAll(/CONTENT_FILES = \[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!));
    expect(registered).toEqual(["steps.js", "content.js"]);
    for (const f of registered) {
      expect(existsSync(join(DIR, f)), f).toBe(true);
      expect(readFileSync(join(DIR, f), "utf8"), f).not.toMatch(/^\s*(import|export)\b/m);
    }
    for (const f of files.filter((x) => x.endsWith(".js"))) {
      const text = readFileSync(join(DIR, f), "utf8");
      expect(text, f).not.toMatch(/from "(?!\.\/)/);
      expect(text, f).not.toMatch(/\brequire\(/);
    }
  });

  it("asks for tabs, storage, alarms and scripting plus localhost, every http and https host only as optional, with no static content_scripts", () => {
    expect([...(manifest.permissions as string[])].sort()).toEqual(["alarms", "scripting", "storage", "tabs"]);
    expect(manifest.host_permissions).toEqual(["http://localhost/*"]);
    expect([...(manifest.optional_host_permissions as string[])].sort()).toEqual(["http://*/*", "https://*/*"]);
    expect(manifest).not.toHaveProperty("content_scripts");
    expect(manifest).not.toHaveProperty("optional_permissions");
    expect(manifest).not.toHaveProperty("externally_connectable");
    expect(manifest).not.toHaveProperty("web_accessible_resources");
  });
});
