import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { callWrite } from "../src/api/registry.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import macosDescriptor from "../src/path-chooser/macos.plugin.js";
import unsupportedDescriptor from "../src/path-chooser/unsupported.plugin.js";
import { CHOOSE_SCRIPT, MacosPathChooser } from "../src/path-chooser/macos-chooser.js";
import type { PathAnswer, PathChooser, PathRequest } from "../src/path-chooser/path-chooser.js";
import type { UserId } from "../src/shared/types.js";
import type { ServerDeps } from "../src/ui/server.js";

// The PathChooser interface, its two plugins and system.choose-path (fakes only). node:child_process is mocked for the
// whole file, so no osascript runs and no dialog opens: each test sets what the fake execFile answers.
type Done = (err: (Error & { code?: number; stderr?: string }) | null, stdout: string, stderr: string) => void;
const child = vi.hoisted(() => ({ calls: [] as { file: string; args: readonly string[] }[], answer: null as null | ((done: (...a: unknown[]) => void) => void) }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: (file: string, args: readonly string[], _opts: unknown, done: (...a: unknown[]) => void) => {
    child.calls.push({ file, args });
    if (child.answer === null) throw new Error("a test reached execFile with no fake answer");
    child.answer(done);
  },
}));

afterEach(() => {
  child.calls = [];
  child.answer = null;
});

const OWNER = "local:owner" as UserId;
const T0 = new Date("2026-12-05T10:00:00Z");
const deps = (path_chooser: PathChooser | null | undefined) =>
  ({ store: {}, scanner: new PatternEgressScanner(async () => []), clock: new FakeClock(T0), settings: path_chooser === undefined ? {} : { path_chooser } }) as unknown as ServerDeps;
const choose = (d: ServerDeps, input: unknown) => callWrite(REGISTRY, d, "system.choose-path", input, OWNER);

/** A fake OS chooser: records each request, and answers with `answer`, or waits until `release` when held. */
class FakeChooser implements PathChooser {
  readonly calls: PathRequest[] = [];
  private release: (() => void) | null = null;
  constructor(private readonly answer: PathAnswer, private readonly hold = false) {}
  async choose(req: PathRequest): Promise<PathAnswer> {
    this.calls.push(req);
    if (this.hold) await new Promise<void>((r) => (this.release = r));
    return this.answer;
  }
  open(): void {
    this.release?.();
  }
}

describe("system.choose-path", () => {
  it("is declared owner-only at POST /api/v1/system/choose-path", () => {
    const c = REGISTRY.capabilities.find((x) => x.id === "system.choose-path");
    expect(c).toMatchObject({ area: "system", permission: "owner", method: "POST", path: "/api/v1/system/choose-path" });
  });

  it("answers the fake chooser's picked path, and a cancel, passing kind and start on", async () => {
    const picked = new FakeChooser({ path: "/Users/me/notes/" });
    expect(await choose(deps(picked), { kind: "folder", start: "/Users/me" })).toEqual({ status: 200, value: { path: "/Users/me/notes/" } });
    expect(picked.calls).toEqual([{ kind: "folder", start: "/Users/me" }]);
    const cancelled = new FakeChooser({ cancelled: true });
    expect(await choose(deps(cancelled), { kind: "file" })).toEqual({ status: 200, value: { cancelled: true } });
    expect(cancelled.calls).toEqual([{ kind: "file" }]);
  });

  it("answers unsupported with no plugins.path_chooser, and with the unsupported plugin", async () => {
    expect(await choose(deps(null), { kind: "folder" })).toEqual({ status: 200, value: { unsupported: true } });
    expect(await choose(deps(undefined), { kind: "folder" })).toEqual({ status: 200, value: { unsupported: true } });
    const none = unsupportedDescriptor.create({} as never) as PathChooser;
    expect(unsupportedDescriptor).toMatchObject({ kind: "path_chooser", name: "unsupported" });
    expect(await choose(deps(none), { kind: "file" })).toEqual({ status: 200, value: { unsupported: true } });
  });

  it("refuses another kind and a start that is not an absolute path with 400, opening no dialog", async () => {
    const c = new FakeChooser({ path: "/x" });
    expect(await choose(deps(c), { kind: "app" })).toMatchObject({ status: 400 });
    expect(await choose(deps(c), { kind: "folder", start: "notes" })).toMatchObject({ status: 400 });
    expect(await choose(deps(c), { kind: "folder", start: "" })).toMatchObject({ status: 400 });
    expect(c.calls).toEqual([]);
  });

  it("answers 409 busy while one dialog is open, and chooses again once it closed", async () => {
    const c = new FakeChooser({ path: "/a" }, true);
    const first = choose(deps(c), { kind: "folder" });
    await vi.waitFor(() => expect(c.calls).toHaveLength(1));
    const second = await choose(deps(c), { kind: "file" });
    expect(second.status).toBe(409);
    expect(JSON.stringify(second.value)).toMatch(/busy/i);
    c.open();
    expect(await first).toEqual({ status: 200, value: { path: "/a" } });
    const again = choose(deps(c), { kind: "file" });
    await vi.waitFor(() => expect(c.calls).toEqual([{ kind: "folder" }, { kind: "file" }]));
    c.open();
    expect(await again).toEqual({ status: 200, value: { path: "/a" } });
  });
});

describe("the macos PathChooser plugin", () => {
  const answer = (err: Parameters<Done>[0], stdout = "", stderr = "") => (done: (...a: unknown[]) => void) => done(err, stdout, stderr);

  it("is the path_chooser plugin macos", () => {
    expect(macosDescriptor).toMatchObject({ kind: "path_chooser", name: "macos" });
    expect(macosDescriptor.create({} as never)).toBeInstanceOf(MacosPathChooser);
  });

  it("passes kind and start as argv to one constant script, and answers the printed POSIX path", async () => {
    child.answer = answer(null, "/Users/me/notes/\n");
    const mac = new MacosPathChooser("darwin");
    expect(await mac.choose({ kind: "folder", start: "/Users/me/x\" & quit" })).toEqual({ path: "/Users/me/notes/" });
    child.answer = answer(null, "/Users/me/a.txt\n");
    expect(await mac.choose({ kind: "file" })).toEqual({ path: "/Users/me/a.txt" });
    expect(child.calls).toEqual([
      { file: "osascript", args: ["-e", CHOOSE_SCRIPT, "folder", "/Users/me/x\" & quit"] },
      { file: "osascript", args: ["-e", CHOOSE_SCRIPT, "file"] },
    ]);
    expect(CHOOSE_SCRIPT).not.toContain("/Users/me");
    expect(CHOOSE_SCRIPT).toContain("on run argv");
  });

  it("answers a user cancel (-128) as cancelled, and rejects any other failure", async () => {
    const mac = new MacosPathChooser("darwin");
    child.answer = answer(Object.assign(new Error("Command failed"), { code: 1 }), "", "execution error: User canceled. (-128)\n");
    expect(await mac.choose({ kind: "file" })).toEqual({ cancelled: true });
    child.answer = answer(Object.assign(new Error("Command failed"), { code: 1 }), "", "execution error: Not authorized. (-1743)\n");
    await expect(mac.choose({ kind: "file" })).rejects.toThrow(/-1743/);
  });

  it("answers unsupported off macOS and runs nothing", async () => {
    for (const platform of ["linux", "win32"] as const) expect(await new MacosPathChooser(platform).choose({ kind: "folder" })).toEqual({ unsupported: true });
    expect(child.calls).toEqual([]);
  });
});

describe("the generated API", () => {
  const ROOT = join(import.meta.dirname, "..");

  it("docs/api/openapi.json and web/src/api/generated.ts list system.choose-path", () => {
    const spec = JSON.parse(readFileSync(join(ROOT, "docs/api/openapi.json"), "utf8")) as { paths: Record<string, Record<string, { operationId?: string }>> };
    expect(spec.paths["/api/v1/system/choose-path"]?.post?.operationId).toBe("system.choose-path");
    const client = readFileSync(join(ROOT, "web/src/api/generated.ts"), "utf8");
    expect(client).toContain("export const systemChoosePath = ");
    expect(client).toContain("/api/v1/system/choose-path");
  });
});
