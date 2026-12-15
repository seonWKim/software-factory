import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CAPTURE_ENV, captureEnv, chromeBrowser } from "../src/shared/chrome-browser.js";
import { type BrowserSession, CaptureUnavailable, type RunExec, captureAll, capturePages } from "../src/shared/screenshots.js";
import { MemoryStorage } from "./helpers/fakes/runner.js";
import { PAGES_TS, PNG, fakeBrowser, noExec, signal } from "./helpers/screenshot-fakes.js";

// Screenshots of changed pages before merge (design 04-screenshots): the capture set, a capture that fails and the Chrome browser.
// A fake browser and memory storage stand in: no test starts a real Chrome.

describe("the capture set", () => {
  it("is every sidebar page, then the item page and the transcript page, each at 390px and 1280px in light and dark", async () => {
    const f = fakeBrowser();
    const storage = new MemoryStorage();
    const out = await captureAll(f.browser, storage, { item_id: "it1", run_id: "run1", exec: noExec, signal });
    expect(out.reason).toBeNull();
    const pages = ["floor", "items", "settings", "item", "transcript", "settings-integrations", "settings-advanced"];
    expect([...new Set(out.captures.map((c) => c.page))]).toEqual(pages);
    for (const page of pages) {
      expect(out.captures.filter((c) => c.page === page).map((c) => `${c.width}-${c.theme}`)).toEqual(["390-light", "390-dark", "1280-light", "1280-dark"]);
    }
    expect(out.captures.find((c) => c.page === "item")).toMatchObject({ key: "it1/run1/item-390-light.png" });
    expect([...storage.data.keys()]).toEqual(out.captures.map((c) => c.key));
    // The item and transcript pages are the fixture's (the capture script fills its IDs), at the heights check:responsive uses.
    expect(f.shots).toContain("items/:item@390x844:light");
    expect(f.shots).toContain("items/:item/runs/:run@1280x800:dark");
    expect(f.opened).toEqual([noExec]);
    expect(f.closed()).toBe(1);
  });

  it("captures the whole page: laid out at the fixed height, then the window grows to the content's full height", async () => {
    const script = await readFile(join(import.meta.dirname, "..", "scripts", "responsive", "capture.mjs"), "utf8");
    const at = (s: string) => script.indexOf(s);
    expect(script).toContain("[data-scroll-root]");
    expect(at("metrics(shoot.height)")).toBeGreaterThan(-1);
    // In order: the fixed height for layout, the page, its full height measured, the window grown to it, the capture with it as the clip.
    const steps = ["metrics(shoot.height)", "page.goto(", "page.eval(FULL_HEIGHT)", "metrics(full)", "height: full", "Page.captureScreenshot"].map(at);
    expect(steps.every((s) => s > -1)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
  });

  it("reads the sidebar pages from the checkout's web/src/pages.ts, as check:responsive does", async () => {
    const real = await readFile(join(import.meta.dirname, "..", "web", "src", "pages.ts"), "utf8");
    const pages = capturePages(real).map((p) => p.name);
    expect(pages).toEqual(expect.arrayContaining(["tasks", "settings", "item", "transcript", "tasks-work"]));
    expect(pages).not.toContain("items");
    expect(capturePages(real).find((p) => p.name === "tasks-work")?.path).toBe("tasks?tab=work");
    // Every sidebar page keeps its default-URL capture, then the item and transcript pages, as before the tabs.
    expect(pages.indexOf("transcript")).toBe(pages.indexOf("item") + 1);
    expect(pages.slice(0, pages.indexOf("item"))).not.toContain("item");
  });

  it("adds one capture per non-default tab of each tabbed page, named <page>-<tab>, and the Evals dialog last", async () => {
    const real = await readFile(join(import.meta.dirname, "..", "web", "src", "pages.ts"), "utf8");
    const pages = capturePages(real);
    const named = new Map(pages.map((p) => [p.name, p]));
    const tabs = ["calendar-schedules", "settings-integrations", "settings-advanced", "plugins-skills", "plugins-tools", "plugins-models", "health-runs", "health-cost", "health-review"];
    expect(tabs.every((n) => named.has(n))).toBe(true);
    expect(named.get("settings-integrations")).toEqual({ name: "settings-integrations", path: "settings?tab=integrations" });
    expect(named.get("plugins-skills")?.open).toBeUndefined();
    // A page's default tab keeps its existing capture and gets no second one.
    expect(["settings-general", "plugins-mcp", "health-overview"].some((n) => named.has(n))).toBe(false);
    expect(named.get("plugins-skills-evals")).toEqual({ name: "plugins-skills-evals", path: "plugins?tab=skills", open: "evals" });
    // A dialog on a tab is named <page>-<tab>-<dialog>.
    expect(named.get("calendar-schedules-new-schedule")).toEqual({ name: "calendar-schedules-new-schedule", path: "calendar?tab=schedules", open: "new-schedule" });
    expect(pages.at(-1)?.name).toBe("plugins-skills-evals");
    // A checkout whose sidebar lacks a tabbed page has none of its tabs; a page with no tabs gains nothing.
    expect(capturePages(PAGES_TS).map((p) => p.name).filter((n) => n.startsWith("plugins") || n.startsWith("health"))).toEqual([]);
    expect(capturePages(PAGES_TS).filter((p) => p.path === "items" || p.path === "")).toEqual([{ name: "floor", path: "" }, { name: "items", path: "items" }]);
  });

  it("the Evals dialog is captured at 390 and 1280, light and dark, under its own name", async () => {
    const real = await readFile(join(import.meta.dirname, "..", "web", "src", "pages.ts"), "utf8");
    const session: BrowserSession = { pages: capturePages(real), async shoot() { return PNG; }, async close() {} };
    const out = await captureAll({ async open() { return session; } }, new MemoryStorage(), { item_id: "it1", run_id: "run1", exec: noExec, signal });
    expect(out.reason).toBeNull();
    for (const page of ["settings-integrations", "plugins-skills", "plugins-skills-evals"]) {
      expect(out.captures.filter((c) => c.page === page).map((c) => `${c.width}-${c.theme}`)).toEqual(["390-light", "390-dark", "1280-light", "1280-dark"]);
    }
    // The tab and its dialog differ in the key's page name, so neither overwrites the other.
    expect(out.captures.find((c) => c.page === "plugins-skills-evals")?.key).toBe("it1/run1/plugins-skills-evals-390-light.png");
  });

  it("a shot with an open step carries it to the capture script, which clicks the marked button and fails the shot when no dialog opens", async () => {
    const script = await readFile(join(import.meta.dirname, "..", "scripts", "responsive", "capture.mjs"), "utf8");
    expect(script).toContain("data-capture-open");
    expect(script).toContain("dialog[open]");
    expect(script).toMatch(/did not open/);
    // The step runs after the page is drawn and before its full height is measured.
    expect(script.indexOf("openDialog(page, shoot.open)")).toBeGreaterThan(script.indexOf("page.goto("));
    expect(script.indexOf("openDialog(page, shoot.open)")).toBeLessThan(script.indexOf("page.eval(FULL_HEIGHT)"));
    const real = await readFile(join(import.meta.dirname, "..", "web", "src", "views", "plugins.tsx"), "utf8");
    expect(real).toContain('data-capture-open="evals"');
    const schedules = await readFile(join(import.meta.dirname, "..", "web", "src", "views", "schedules.tsx"), "utf8");
    expect(schedules).toContain('data-capture-open="new-schedule"');
  });
});

describe("a capture that fails", () => {
  it("ends with the captures it has and a reason, and closes the browser", async () => {
    const f = fakeBrowser({ failAt: 3 });
    const storage = new MemoryStorage();
    const out = await captureAll(f.browser, storage, { item_id: "it1", run_id: "run1", exec: noExec, signal });
    expect(out.captures.map((c) => c.key)).toEqual(["it1/run1/floor-390-light.png", "it1/run1/floor-390-dark.png"]);
    expect(out.reason).toBe("the capture of floor at 1280px, light failed: Page.captureScreenshot: target closed");
    expect(storage.data.size).toBe(out.captures.length);
    expect(f.closed()).toBe(1);
  });

  it("a browser that cannot start (no Chrome) gives its reason and no capture", async () => {
    const out = await captureAll(fakeBrowser({ refuse: new CaptureUnavailable("Chrome is not installed on this worker") }).browser, new MemoryStorage(), { item_id: "i", run_id: "r", exec: noExec, signal });
    expect(out).toEqual({ captures: [], reason: "Chrome is not installed on this worker" });
  });
});

describe("the Chrome browser", () => {
  /**
   * An exec standing in for the run's sandbox: records every command; `test -f` finds the script when `script` is set,
   * `cat` prints PAGES_TS, and the capture script's stdout is `script` given the stdin.
   */
  function sandboxExec(script: ((stdin: string) => string) | null) {
    const calls: { cmd: string; env: Readonly<Record<string, string>>; stdin: string | undefined }[] = [];
    const exec: RunExec = async (cmd, o) => {
      calls.push({ cmd: cmd.join(" "), env: o.env, stdin: o.stdin });
      if (cmd[0] === "test") return { exit_code: script ? 0 : 1, stdout: "", stderr: "" };
      if (cmd[0] === "cat") return { exit_code: 0, stdout: PAGES_TS, stderr: "" };
      return { exit_code: 0, stdout: script!(o.stdin ?? ""), stderr: "" };
    };
    return { exec, calls };
  }
  const line = (m: unknown) => `${JSON.stringify(m)}\n`;

  it("passes the capture script only the env Chrome needs: no token or secret", async () => {
    const env = captureEnv({ PATH: "/usr/bin", HOME: "/home/o", GITHUB_TOKEN: "ghp_x", ANTHROPIC_API_KEY: "sk-x", SF_SECRET: "s", CHROME_PATH: "/c" });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/o", CHROME_PATH: "/c" });
    expect(CAPTURE_ENV.some((k) => /TOKEN|KEY|SECRET|PASSWORD/.test(k))).toBe(false);
    const s = sandboxExec(() => line({ ready: true }));
    await captureAll(chromeBrowser({ PATH: "/usr/bin", GITHUB_TOKEN: "ghp_x" }), new MemoryStorage(), { item_id: "i", run_id: "r", exec: s.exec, signal });
    expect(s.calls.map((c) => c.env)).toEqual(s.calls.map(() => ({ PATH: "/usr/bin" })));
  });

  it("runs every command through the run's exec, the capture once with the fixed shots on stdin, one PNG line per shot", async () => {
    const s = sandboxExec((stdin) => line({ ready: true }) + stdin.trim().split("\n").map((l) => {
      const { shoot } = JSON.parse(l) as { shoot: { path: string; width: number; theme: string } };
      return line(shoot.path === "settings" ? { error: "boom" } : { png: Buffer.from(`${shoot.path}@${shoot.width}${shoot.theme}`).toString("base64") });
    }).join(""));
    const storage = new MemoryStorage();
    const out = await captureAll(chromeBrowser(), storage, { item_id: "i", run_id: "r", exec: s.exec, signal });
    expect(s.calls.map((c) => c.cmd)).toEqual(["test -f scripts/responsive/capture.mjs", "cat web/src/pages.ts", "node --disable-warning=ExperimentalWarning scripts/responsive/capture.mjs"]);
    const shots = s.calls[2]!.stdin!.trim().split("\n").map((l) => JSON.parse(l) as { shoot: { path: string } });
    expect(shots.map((x) => x.shoot.path)).toEqual(expect.arrayContaining(["", "items", "settings", "items/:item", "items/:item/runs/:run", "settings?tab=integrations"]));
    expect(out.captures.map((c) => c.page)).toEqual(["floor", "floor", "floor", "floor", "items", "items", "items", "items"]);
    expect(out.reason).toBe("the capture of settings at 390px, light failed: boom");
    expect(Buffer.from(storage.data.get("i/r/items-1280-dark.png")!).toString()).toBe("items@1280dark");
  });

  it("sends a dialog shot's open step on stdin; a dialog that does not open fails that shot with its reason and keeps the captures before it", async () => {
    const real = await readFile(join(import.meta.dirname, "..", "web", "src", "pages.ts"), "utf8");
    let stdin = "";
    const exec: RunExec = async (cmd, o) => {
      if (cmd[0] === "test") return { exit_code: 0, stdout: "", stderr: "" };
      if (cmd[0] === "cat") return { exit_code: 0, stdout: real, stderr: "" };
      stdin = o.stdin ?? "";
      const replies = stdin.trim().split("\n").map((l) => {
        const { shoot } = JSON.parse(l) as { shoot: { open?: string } };
        return line(shoot.open === "evals" ? { error: `the ${shoot.open} dialog did not open` } : { png: Buffer.from("x").toString("base64") });
      });
      return { exit_code: 0, stdout: line({ ready: true }) + replies.join(""), stderr: "" };
    };
    const out = await captureAll(chromeBrowser(), new MemoryStorage(), { item_id: "i", run_id: "r", exec, signal });
    const sent = stdin.trim().split("\n").map((l) => (JSON.parse(l) as { shoot: { path: string; open?: string } }).shoot);
    expect(sent.filter((x) => x.open).map((x) => `${x.path}:${x.open}`)).toEqual([...Array(4).fill("calendar?tab=schedules:new-schedule"), ...Array(4).fill("plugins?tab=skills:evals")]);
    expect(sent.filter((x) => !x.open).every((x) => !("open" in x))).toBe(true);
    expect(out.reason).toBe("the capture of plugins-skills-evals at 390px, light failed: the evals dialog did not open");
    expect(out.captures.map((c) => c.page)).toContain("plugins-skills");
    expect(out.captures.map((c) => c.page)).toContain("calendar-schedules-new-schedule");
    expect(out.captures.map((c) => c.page)).not.toContain("plugins-skills-evals");
  });

  it("a script that reports Chrome missing, a checkout with no script, or a script that stops short is a reason", async () => {
    const missing = sandboxExec(() => line({ error: "Chrome is not installed on this worker (set CHROME_PATH)", unavailable: true }));
    expect(await captureAll(chromeBrowser(), new MemoryStorage(), { item_id: "i", run_id: "r", exec: missing.exec, signal })).toEqual({
      captures: [], reason: "Chrome is not installed on this worker (set CHROME_PATH)",
    });
    const none = sandboxExec(null);
    expect((await captureAll(chromeBrowser(), new MemoryStorage(), { item_id: "i", run_id: "r", exec: none.exec, signal })).reason).toBe("the checkout has no scripts/responsive/capture.mjs");
    const short = sandboxExec(() => line({ ready: true }) + line({ png: Buffer.from("x").toString("base64") }));
    const out = await captureAll(chromeBrowser(), new MemoryStorage(), { item_id: "i", run_id: "r", exec: short.exec, signal });
    expect(out.captures).toHaveLength(1);
    expect(out.reason).toBe("the capture of floor at 390px, dark failed: the capture script exited");
  });

  it("the capture script seeds the fixture store only and writes no file in the repository or .playwright-mcp/", async () => {
    const text = await readFile(join(import.meta.dirname, "..", "scripts", "responsive", "capture.mjs"), "utf8");
    expect(text).toMatch(/import\("\.\/fixture\.mjs"\)/);
    expect(text).not.toMatch(/factory\.config|\.factory\/|\.playwright-mcp|writeFile/);
  });

  it("is never a host process: no child_process import", async () => {
    const text = await readFile(join(import.meta.dirname, "..", "src", "shared", "chrome-browser.ts"), "utf8");
    expect(text).not.toMatch(/child_process|spawn\(/);
  });
});
