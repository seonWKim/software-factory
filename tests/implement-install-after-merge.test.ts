import { describe, expect, it, vi } from "vitest";
import { installAfterMerge } from "../src/worker/runs/implement/implement-sync.js";

// The install step after the base merge (design 04-pre-push-gates): fakes for git and the check runner, no install cache dir.
const INSTALL = ["npm", "ci"];

function fixture(changed: string, installFails = false, repo: Record<string, unknown> = {}) {
  const ran: string[][][] = [];
  const w = {
    cfg: { repo: { install_command: INSTALL, ...repo } },
    d: { install_cache: undefined, toolEnv: {}, sandbox: { exec: vi.fn() }, log: { info: vi.fn(), warn: vi.fn() } },
    git: vi.fn(async (_h: unknown, args: string[]) => (args[0] === "diff" ? changed : "")),
    runCheckList: vi.fn(async (_r: unknown, _h: unknown, _s: unknown, o: { commands: string[][] }) => {
      ran.push(o.commands);
      const command = o.commands[0]!;
      return installFails
        ? { results: [], failed: { command, ok: false, how: "exited 1", tail: "boom" } }
        : { results: [], failed: null };
    }),
  };
  const call = () => installAfterMerge(w as never, {} as never, { id: "wi_1" } as never, {} as never, new AbortController().signal, "abc123");
  return { w, ran, call };
}

describe("installAfterMerge", () => {
  it("runs the install step once when the merge changed package-lock.json", async () => {
    const f = fixture("package-lock.json\n");
    await f.call();
    expect(f.ran).toEqual([[INSTALL]]);
    expect(f.w.git).toHaveBeenCalledWith({}, expect.arrayContaining(["diff", "--name-only", "abc123", "HEAD", "package.json", "package-lock.json"]));
  });

  it("uses repo.install_commands when set", async () => {
    const f = fixture("package.json\n", false, { install_commands: [["a"], ["b"]] });
    await f.call();
    expect(f.ran).toEqual([[["a"], ["b"]]]);
  });

  it("runs no install when neither package file changed", async () => {
    const f = fixture("");
    await f.call();
    expect(f.w.runCheckList).not.toHaveBeenCalled();
  });

  it("fails as an infra warm_failed naming the install command when the install fails", async () => {
    const f = fixture("package.json\n", true);
    const err = await f.call().catch((e: unknown) => e) as { code: string; infra: boolean; message: string; extra: { output_tail?: string } };
    expect(err.code).toBe("warm_failed");
    expect(err.infra).toBe(true);
    expect(err.message).toContain("npm ci");
    expect(err.extra.output_tail).toBe("boom");
    expect(f.w.runCheckList).toHaveBeenCalledTimes(1);
  });
});
