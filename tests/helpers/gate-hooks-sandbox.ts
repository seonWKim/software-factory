import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExecOptions, ExecResult, Sandbox, SandboxHandle } from "../../src/shared/sandbox.js";

// The fake sandbox and hook runner of the gate hook tests: a fake `claude` reads the --settings the runner passes and
// runs the hook commands it finds there, as Claude Code would, against a fake git and fake check commands.

export const BIN = "fake-claude";

const RESULT = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", usage: {} })}\n`;

export interface HookCall {
  out: string;
  code: number | null;
}

/**
 * Runs one hook command as Claude Code does: a shell line, the event JSON on stdin. Its timeout kills the whole
 * process group: a shell that does not exec its command (dash) would leave the node hook holding stdout open.
 */
export function runHook(command: string, input: unknown, timeoutMs = 20_000): Promise<HookCall> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { stdio: ["pipe", "pipe", "pipe"], detached: true });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (out += c));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ out, code });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export interface Hooks {
  PreToolUse?: { matcher: string; hooks: { command: string; timeout: number }[] }[];
  Stop?: { hooks: { command: string; timeout: number }[] }[];
}

/** What the fake agent can do: its settings, a tool call through PreToolUse, and a stop through Stop. */
export interface Agent {
  args: readonly string[];
  hooks: Hooks | undefined;
  workdir: string;
  /** Edit or Write `path`: the PreToolUse hook first; written only when not denied. Returns the deny reason, if any. */
  write(tool: "Edit" | "Write", path: string): Promise<string | null>;
  /** Tries to stop; returns the block reason, or null when the stop is allowed. */
  stop(): Promise<string | null>;
}

/** A fake `git check-attr -z linguist-generated -- <paths>` reply for `cmd`: `set` for the paths in `generated`. */
function checkAttrOut(cmd: readonly string[], generated: readonly string[]): string {
  return cmd.slice(cmd.indexOf("--") + 1).map((p) => `${p}\0linguist-generated\0${generated.includes(p) ? "set" : "unspecified"}\0`).join("");
}

/** Makes `sandbox`'s `git check-attr` report `generated` as the base's linguist-generated files; other calls go through. */
export function markGenerated(sandbox: Pick<Sandbox, "exec">, generated: readonly string[]): void {
  const exec = sandbox.exec.bind(sandbox);
  sandbox.exec = async (h, cmd, o) => {
    const r = await exec(h, cmd, o);
    return cmd[0] === "git" && cmd.includes("check-attr") ? { ...r, exit_code: 0, stdout: checkAttrOut(cmd, generated) } : r;
  };
}

export class GateSandbox implements Sandbox {
  async updateBase(): Promise<string> {
    return "base";
  }
  /** `git rev-list` output by argument line; default: none. */
  revLists: Record<string, string> = {};
  numstat = "";
  /** The paths `git check-attr` reports `linguist-generated: set` for (the base's generated marks). */
  generated: string[] = [];
  /** What test selection reads: the changed files, the tracked files and `git grep`'s import lines (each `path\0line`). */
  changed: string[] = [];
  tracked: string[] = [];
  imports: string[] = [];
  /** Check commands by argv joined with spaces: exit code, output and how long it takes. Default: pass at once. */
  checks: Record<string, { exit: number; out: string; ms?: number }> = {};
  /** Every non-claude command, in order. */
  commands: string[] = [];
  /** The commands stopped by their abort signal: the real sandboxes kill the whole process group then. */
  killed: string[] = [];
  gitThrows = false;
  agent: (a: Agent) => Promise<void> = async () => {};
  claudeArgs: string[] = [];
  /** The timeout the claude exec got: the runner's backstop. */
  claudeTimeoutMs: number | undefined;

  async create(): Promise<SandboxHandle> {
    throw new Error("unused");
  }
  async destroy(): Promise<void> {}
  async copyIn(): Promise<void> {}
  async copyOut(): Promise<void> {}
  async exec(h: SandboxHandle, cmd: readonly string[], o: ExecOptions): Promise<ExecResult> {
    const res = (exit_code: number, stdout = ""): ExecResult => ({ exit_code, signal: null, stdout, stderr: "", timed_out: false });
    if (cmd[0] === BIN) {
      this.claudeArgs = [...cmd];
      this.claudeTimeoutMs = o.timeout_ms;
      const settings = JSON.parse(cmd[cmd.indexOf("--settings") + 1]!) as { hooks?: Hooks };
      const hooks = settings.hooks;
      // The real sandboxes kill the CLI on its signal or its timeout; the fake agent is left behind.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ended = new Promise<ExecResult>((resolve) => {
        const killed = (timed_out: boolean): ExecResult => ({ exit_code: null, signal: "SIGTERM", stdout: "", stderr: "", timed_out });
        o.signal?.addEventListener("abort", () => resolve(killed(false)), { once: true });
        if (o.timeout_ms) timer = setTimeout(() => resolve(killed(true)), o.timeout_ms);
      });
      const agent = this.agent({
        args: cmd,
        hooks,
        workdir: h.workdir,
        write: async (tool, path) => {
          const hook = hooks?.PreToolUse?.find((m) => new RegExp(`^(${m.matcher})$`).test(tool))?.hooks[0];
          if (hook) {
            const r = await runHook(hook.command, { hook_event_name: "PreToolUse", tool_name: tool, tool_input: { file_path: path, content: "x" }, cwd: h.workdir });
            const reply = r.out ? (JSON.parse(r.out) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }) : {};
            if (reply.hookSpecificOutput?.permissionDecision === "deny") return reply.hookSpecificOutput.permissionDecisionReason ?? "denied";
          }
          mkdirSync(join(path, ".."), { recursive: true });
          await writeFile(path, "x");
          return null;
        },
        stop: async () => {
          const hook = hooks?.Stop?.[0]?.hooks[0];
          if (!hook) return null;
          const r = await runHook(hook.command, { hook_event_name: "Stop", stop_hook_active: false });
          const reply = r.out ? (JSON.parse(r.out) as { decision?: string; reason?: string }) : {};
          return reply.decision === "block" ? reply.reason ?? "blocked" : null;
        },
      }).then(() => res(0, RESULT));
      try {
        return await Promise.race([agent, ended]);
      } finally {
        clearTimeout(timer);
      }
    }
    const line = cmd.join(" ");
    this.commands.push(line);
    if (cmd[0] === "git") {
      if (this.gitThrows) throw new Error("git is not there");
      const args = cmd.slice(1).join(" ");
      if (args.startsWith("rev-list")) return res(0, this.revLists[args] ?? "");
      if (args.startsWith("diff --numstat")) return res(0, this.numstat);
      if (args.includes("check-attr")) {
        return res(0, checkAttrOut(cmd, this.generated));
      }
      if (args.startsWith("diff --name-only")) return res(0, this.changed.map((p) => `${p}\0`).join(""));
      if (args.startsWith("ls-files")) return res(0, this.tracked.map((p) => `${p}\0`).join(""));
      if (args.startsWith("grep")) return res(this.imports.length > 0 ? 0 : 1, this.imports.join("\n"));
      return res(0, "");
    }
    if (o.signal?.aborted) return res(1);
    const c = this.checks[line] ?? { exit: 0, out: "" };
    if (c.ms) {
      const aborted = await new Promise<boolean>((r) => {
        const t = setTimeout(() => r(false), c.ms);
        o.signal?.addEventListener("abort", () => (clearTimeout(t), r(true)), { once: true });
      });
      if (aborted) {
        this.killed.push(line);
        return { exit_code: null, signal: "SIGTERM", stdout: "", stderr: "", timed_out: false };
      }
    }
    return res(c.exit, c.out);
  }
}
