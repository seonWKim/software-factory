import type { PassportChecker, ResourceRef } from "../../identity/index.js";
import type { ToolBroker, ToolCallContext, ToolDescriptor, ToolResult } from "../../shared/tool-broker.js";

/** The audience a run passport names (src/worker/passports/run-passports.ts): only the broker accepts it. */
const AUDIENCE = "tool-broker";

/** The run passport the worker minted for a run, as this process holds it. A chat session's names no branch. */
export interface HeldRunPassport {
  readonly token: string;
  readonly project: string;
  readonly branch?: string;
}

/**
 * G2 with passports (RFC 0015 §8 "Tools", M9): every call is checked against the run's passport before the inner
 * broker sees it. The check is offline (HMAC chain, expiry, the deny list of Identity's last tick) and audited in
 * authz_audit. Refused: a run with no passport in this process (audited too, as `passport_missing`), a revoked or
 * expired passport (or a revoked parent), a tool, run, item or branch the passport does not name. Only stricter than
 * the inner broker, which still checks the lease, the branch prefix and egress itself. Worker runs, interactive
 * sessions and chat sessions all call through it (design 05-interactive-sessions, 04-chat-agent).
 */
export class PassportToolBroker implements ToolBroker {
  constructor(
    /** The guarded broker; public so startup checks and tests can see which plugin is wired. */
    readonly inner: ToolBroker,
    private readonly deps: {
      checker: PassportChecker;
      passportOf: (run: string) => HeldRunPassport | null;
    },
  ) {}

  listTools(grants: readonly string[]): ToolDescriptor[] {
    return this.inner.listTools(grants);
  }

  allTools(): readonly ToolDescriptor[] {
    return this.inner.allTools();
  }

  async call(ctx: ToolCallContext, name: string, args: unknown): Promise<ToolResult> {
    const held = this.deps.passportOf(ctx.run_id);
    // A tool that names a branch is checked on it; one that names none (a comment) acts on the run's own.
    const branch = branchArg(args) ?? held?.branch;
    const resource: ResourceRef = {
      project: held?.project ?? null,
      item: ctx.work_item_id,
      run: ctx.run_id,
      ...(branch !== undefined && { branch }),
      tool: name,
      audience: AUDIENCE,
    };
    if (!held) {
      await this.deps.checker.refuse("use_tool", resource, "passport_missing");
      return { ok: false, error_code: "passport_missing", message: `run ${ctx.run_id} holds no run passport` };
    }
    const decision = await this.deps.checker.check(held.token, "use_tool", resource);
    if (!decision.allow) return { ok: false, error_code: "passport_denied", message: `${name}: ${decision.reason}` };
    return this.inner.call(ctx, name, args);
  }
}

/** The run kind a chat session's passport is minted for: no forge tool of its own, only the chat's read-only tools. */
export const CHAT_PASSPORT_KIND = "chat";

/** Where a chat session's passport is minted and held (RunPassports). */
interface ChatPassports {
  begin(req: { run: string; lease_token: number; kind: string; project: string; grants: readonly string[]; hold_as: string }): Promise<unknown>;
  end(run: string, lease_token: number): void;
  passportOf(run: string): HeldRunPassport | null;
}

/** A chat turn's broker behind G2, and `end`, which drops the turn's passport from this process. */
export interface GuardedChat {
  readonly broker: ToolBroker;
  end(): void;
}

/**
 * G2 for the chat (design 04-chat-agent): for one turn of the chat session whose call context names `run`
 * (`chat:<session id>`), mints a passport keyed by that run, naming no item and no branch, narrowed to the read-only
 * tools `inner` serves, and wraps `inner` in PassportToolBroker under it. Each turn mints its own, held under the
 * turn's key (`<run>#<n>`, a counter standing in for a lease token) and read only by the turn's broker, so overlapping
 * turns of one session never share a passport: whichever ends first, the other keeps its.
 */
export function chatPassportGuard(d: { checker: PassportChecker; passports: ChatPassports; project: () => Promise<string> }) {
  let minted = 0;
  return async (run: string, inner: ToolBroker): Promise<GuardedChat> => {
    const lease_token = ++minted;
    const hold_as = `${run}#${lease_token}`;
    const grants = inner.allTools().filter((t) => t.read_only).map((t) => t.name);
    await d.passports.begin({ run, lease_token, kind: CHAT_PASSPORT_KIND, project: await d.project(), grants, hold_as });
    return {
      // A call naming another run finds no passport here; the checker refuses and audits it.
      broker: new PassportToolBroker(inner, { checker: d.checker, passportOf: (r) => (r === run ? d.passports.passportOf(hold_as) : null) }),
      end: () => d.passports.end(hold_as, lease_token),
    };
  };
}

function branchArg(args: unknown): string | null {
  const b = typeof args === "object" && args !== null ? (args as { branch?: unknown }).branch : undefined;
  return typeof b === "string" ? b : null;
}
