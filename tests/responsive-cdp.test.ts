// The Chrome driver of `npm run check:responsive` (scripts/responsive/cdp.mjs) never waits for ever and leaves no Chrome
// behind (design 09-dashboard-api, Responsive check). No browser: a stand-in socket, and a script in Chrome's place.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const CDP = pathToFileURL(join(fileURLToPath(new URL("..", import.meta.url)), "scripts", "responsive", "cdp.mjs")).href;
interface Socket { send(text: string): void; onmessage?: (m: { data: string }) => void; onclose?: () => void }
interface PageLike { where: string; eval(script: string): Promise<unknown>; frames(): Promise<void> }
const { Page, orphans } = (await import(CDP)) as {
  Page: new (ws: Socket, o: { step_ms: number }) => PageLike;
  orphans: (ps: string) => { pid: number; profile: string }[];
};
const cdp = (await import(CDP)) as {
  newestChromeCrashReport: (dir: string, since: number) => Promise<string | null>;
  launch: (binary: string, o: { reports: string }) => Promise<unknown>;
};

/** A page whose script answers only once the tab is brought to the front, or never; with the methods it was sent. */
function hiddenTab(wakes: boolean) {
  const sent: string[] = [];
  let script = 0;
  const ws: Socket = {
    send(text) {
      const { id, method } = JSON.parse(text) as { id: number; method: string };
      sent.push(method);
      if (method === "Runtime.evaluate") script = id;
      if (method === "Page.bringToFront" && wakes) queueMicrotask(() => ws.onmessage!({ data: JSON.stringify({ id: script, result: { result: { value: "drawn" } } }) }));
    },
  };
  const page = new Page(ws, { step_ms: 20 });
  page.where = "health-activity 390x844 dark";
  return { page, ws, sent };
}

afterEach(() => void vi.restoreAllMocks());

describe("a step with no answer", () => {
  it("wakes the tab with a warning naming the page, and runs the script only once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { page, sent } = hiddenTab(true);
    expect(await page.eval("click()")).toBe("drawn");
    expect(warn.mock.calls.flat().join()).toContain("health-activity 390x844 dark");
    expect(sent.filter((m) => m === "Runtime.evaluate")).toHaveLength(1);
  });

  it("a hidden tab is woken before its frames are waited for, not after the limit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent: string[] = [];
    const ws: Socket = {
      send(text) {
        const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: { expression?: string } };
        sent.push(params.expression?.includes("requestAnimationFrame") ? "frames" : method);
        queueMicrotask(() => ws.onmessage!({ data: JSON.stringify({ id, result: { result: { value: "hidden" } } }) }));
      },
    };
    await new Page(ws, { step_ms: 5_000 }).frames();
    expect(sent.indexOf("Page.bringToFront")).toBeGreaterThan(-1);
    expect(sent.indexOf("Page.bringToFront")).toBeLessThan(sent.indexOf("frames"));
  });

  it("fails naming the page when waking the tab does not help", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(hiddenTab(false).page.eval("1")).rejects.toThrow(/^health-activity 390x844 dark: Runtime.evaluate did not answer/);
  });

  it("fails at once when Chrome is gone", async () => {
    const { page, ws } = hiddenTab(false);
    const answer = page.eval("1");
    ws.onclose!();
    await expect(answer).rejects.toThrow("Chrome closed the connection");
    await expect(page.eval("2")).rejects.toThrow("Chrome closed the connection");
  });

  it("fails at once when only the tab crashed", async () => {
    const { page, ws } = hiddenTab(false);
    const answer = page.eval("1");
    ws.onmessage!({ data: JSON.stringify({ method: "Inspector.targetCrashed", params: {} }) });
    await expect(answer).rejects.toThrow("the tab crashed");
  });
});

describe("no Chrome stays behind", () => {
  it("only a main process of pid 1 with one of the check's own profiles is an orphan", () => {
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const ours = "--user-data-dir=/var/folders/x/T/sf-responsive-chrome-Ab12Cd";
    expect(orphans([
      `  101     1 ${chrome} --headless=new ${ours} --no-first-run`,
      `  102   900 ${chrome} --headless=new ${ours}`, // a running check's
      `  103     1 ${chrome} Helper --type=renderer ${ours}`,
      `  104     1 ${chrome}`, // the owner's
      `  105     1 ${chrome} --user-data-dir=/tmp/other-sf-responsive-chrome-Ab12Cd`,
      `  106     1 ${chrome} --user-data-dir=/tmp/sf-responsive-chrome-Ab12Cd/../../home`,
    ].join("\n"))).toEqual([{ pid: 101, profile: "/var/folders/x/T/sf-responsive-chrome-Ab12Cd" }]);
  });

  it("a check that is stopped ends its Chrome and removes the profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-cdp-test-"));
    try {
      const [pidFile, fake] = [join(dir, "pid"), join(dir, "chrome")];
      writeFileSync(fake, `#!/bin/sh\necho $$ > ${pidFile}.new && mv ${pidFile}.new ${pidFile}\nexec sleep 60\n`);
      chmodSync(fake, 0o755);
      const check = spawn(process.execPath, ["--input-type=module", "-e", `(await import(${JSON.stringify(CDP)})).launch(${JSON.stringify(fake)})`], { env: { ...process.env, TMPDIR: dir }, stdio: "ignore" });
      const ended = new Promise<number | null>((r) => check.once("exit", r));
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });
      check.kill("SIGTERM");
      expect(await ended).toBe(143);
      const pid = Number(readFileSync(pidFile, "utf8"));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      expect(readdirSync(dir).filter((f) => f.startsWith("sf-responsive-chrome-"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("the crash report of a Chrome that exited on a signal", () => {
  const dirs: string[] = [];
  const folder = () => { const d = mkdtempSync(join(tmpdir(), "crash-reports-")); dirs.push(d); return d; };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const aborting = () => {
    const bin = join(folder(), "chrome");
    writeFileSync(bin, "#!/bin/sh\nkill -ABRT $$\n");
    chmodSync(bin, 0o755);
    return bin;
  };

  it("finds the newest Chrome report written since the attempt started, and ignores the rest", async () => {
    const dir = folder();
    const old = join(dir, "Google Chrome-old.ips");
    writeFileSync(old, "");
    utimesSync(old, 1, 1);
    writeFileSync(join(dir, "Other App.ips"), "");
    writeFileSync(join(dir, "Google Chrome Helper-1.crash"), "");
    const newest = join(dir, "Google Chrome-new.ips");
    writeFileSync(newest, "");
    utimesSync(newest, Date.now() / 1000 + 5, Date.now() / 1000 + 5);
    expect(await cdp.newestChromeCrashReport(dir, Date.now() - 60_000)).toBe(newest);
  });

  it("finds none in a folder with no Chrome report, or no folder", async () => {
    const dir = folder();
    writeFileSync(join(dir, "Other App.ips"), "");
    expect(await cdp.newestChromeCrashReport(dir, 0)).toBeNull();
    expect(await cdp.newestChromeCrashReport(join(dir, "missing"), 0)).toBeNull();
  });

  it("names the report in the launch failure, or says none was found", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const empty = folder();
    await expect(cdp.launch(aborting(), { reports: empty })).rejects.toThrow(/signal SIGABRT; no Chrome crash report found in /);
    const withReport = folder();
    const report = join(withReport, "Google Chrome-2026.ips");
    const bin = aborting();
    // The report appears while the attempt runs: the fake Chrome writes it before it aborts.
    writeFileSync(bin, `#!/bin/sh\n: > "${report}"\nkill -ABRT $$\n`);
    await expect(cdp.launch(bin, { reports: withReport })).rejects.toThrow(`crash report: ${report}`);
  });
});
