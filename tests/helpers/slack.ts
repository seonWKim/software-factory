// A fake Slack for the `slack` source tests (issue #109): the Web API calls the source makes, and a Socket Mode
// connection a test pushes envelopes into. Every value here is an obvious fake: no token-shaped strings.

import { expect } from "vitest";
import { OwnerAuth } from "../../src/core/authorize.js";
import { ControllerRole } from "../../src/runtime/roles/controller-role.js";
import { Listener } from "../../src/core/listener.js";
import type { Logger } from "../../src/shared/log.js";
import type { UserId, WorkItem } from "../../src/shared/types.js";
import type { AuthAction, AuthDecision, AuthProvider, ExternalIdentity, Principal } from "../../src/shared/auth-provider.js";
import type { FactoryStore } from "../../src/interfaces/factory-store.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../../src/shared/llm-provider.js";
import type { Secret, SecretName } from "../../src/shared/secret-store.js";
import { FakeClock } from "../../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../../src/impl/egress/pattern-egress-scanner.js";
import { ACTION_MAKE_TASK } from "../../src/impl/source/slack-format.js";
import { TOP_LEVEL_FACT } from "../../src/core/interpret.js";
import { parseSettingsArgs, runSettings } from "../../src/settings-cmd.js";
import { SlackSource, slackSourceId } from "../../src/impl/source/slack-source.js";
import { FakeForge } from "./fakes/forge.js";
import { FakeSource } from "./fakes/source.js";
import { config, recordingLog, triageSpec, waitFor } from "./fakes/config.js";
import { claimNext } from "./bus-claim.js";
import { newStore, w1 } from "./store.js";
import { classifierAnswer } from "./classifier.js";
import { SlackApiError, type SlackApi, type SlackMessage, type SlackPost, slackFileUrl } from "../../src/impl/source/slack-api.js";
import type { SocketConnection, SocketConnector } from "../../src/impl/source/slack-socket.js";

export const TEAM = "T0TEAM";
export const BOT = "U0BOT";
export const CHANNEL = "C0LISTED";
export const OTHER_CHANNEL = "C0UNLISTED";

/** One message the fake Slack holds, in a thread. */
interface FakeMessage extends SlackMessage {
  channel: string;
  thread_ts: string;
  blocks?: readonly unknown[];
}

export class FakeSlackApi implements SlackApi {
  messages: FakeMessage[] = [];
  /** Every write call in order, for "nothing else was posted" checks. */
  calls: { method: "postMessage" | "updateMessage"; text: string; blocks?: readonly unknown[] }[] = [];
  identityCalls = 0;
  /** conversations.replies calls (thread reads). */
  threadReplyCalls = 0;
  /** Reactions on messages, each at most once, as Slack keeps them; `reactCalls` counts every call. */
  reactions: { channel: string; ts: string; name: string }[] = [];
  reactCalls = 0;
  /** A Slack error code every react call fails with, e.g. `missing_scope`; null: reacting works. */
  failReact: string | null = null;
  /** Every views.open call that worked, in order. */
  views: { trigger_id: string; view: unknown }[] = [];
  /** A Slack error code every views.open call fails with, e.g. `expired_trigger_id`; null: opening works. */
  failViews: string | null = null;
  /** Called on each views.open before it answers (a test reads what was acked by then). */
  onOpenView: (() => void) | null = null;
  private next = 5000;

  async identity(): Promise<{ team_id: string; user_id: string }> {
    this.identityCalls++;
    return { team_id: TEAM, user_id: BOT };
  }
  async openSocketUrl(): Promise<string> {
    return "wss://socket.fake.test/link";
  }
  async postMessage(m: SlackPost): Promise<{ ts: string }> {
    const ts = `1800000000.${String(this.next++).padStart(6, "0")}`;
    this.calls.push({ method: "postMessage", text: m.text, ...(m.blocks ? { blocks: m.blocks } : {}) });
    this.messages.push({
      ts, user: BOT, bot_id: "B0BOT", channel: m.channel, thread_ts: m.thread_ts, text: m.text,
      ...(m.blocks ? { blocks: m.blocks } : {}), ...(m.metadata ? { metadata: m.metadata } : {}),
    });
    return { ts };
  }
  async updateMessage(m: Omit<SlackPost, "thread_ts"> & { ts: string }): Promise<void> {
    this.calls.push({ method: "updateMessage", text: m.text, ...(m.blocks ? { blocks: m.blocks } : {}) });
    const msg = this.messages.find((x) => x.channel === m.channel && x.ts === m.ts);
    if (!msg) throw new SlackApiError("chat.update", "message_not_found");
    msg.text = m.text;
    if (m.blocks) msg.blocks = m.blocks;
    if (m.metadata) msg.metadata = m.metadata;
  }
  async threadReplies(channel: string, thread_ts: string): Promise<SlackMessage[]> {
    this.threadReplyCalls++;
    return this.messages.filter((m) => m.channel === channel && m.thread_ts === thread_ts);
  }
  /** Like HttpSlackApi: a reaction already there is success, not a second one. */
  async react(channel: string, ts: string, name: string): Promise<void> {
    this.reactCalls++;
    if (this.failReact !== null) throw new SlackApiError("reactions.add", this.failReact);
    if (!this.reactions.some((r) => r.channel === channel && r.ts === ts && r.name === name)) this.reactions.push({ channel, ts, name });
  }

  async openView(trigger_id: string, view: unknown): Promise<void> {
    this.onOpenView?.();
    if (this.failViews !== null) throw new SlackApiError("views.open", this.failViews);
    this.views.push({ trigger_id, view });
  }
  /** Every views.update call, in order. */
  updatedViews: { view_id: string; view: unknown }[] = [];
  async updateView(view_id: string, view: unknown): Promise<void> {
    this.updatedViews.push({ view_id, view });
  }
  /** Every views.push call, in order. */
  pushedViews: { trigger_id: string; view: unknown }[] = [];
  async pushView(trigger_id: string, view: unknown): Promise<void> {
    this.pushedViews.push({ trigger_id, view });
  }

  /** Files a download returns, by private URL. */
  files = new Map<string, Uint8Array>();
  /** Every downloadFile call's URL, in order. */
  downloads: string[] = [];
  /** A Slack error code every download fails with, e.g. `missing_scope`; null: downloading works. */
  failDownload: string | null = null;
  /** Like HttpSlackApi: only a slack.com https URL is fetched, never one over `max_bytes`. */
  async downloadFile(url: string, max_bytes: number): Promise<Uint8Array> {
    if (!slackFileUrl(url)) throw new SlackApiError("files.download", "bad_url");
    this.downloads.push(url);
    if (this.failDownload !== null) throw new SlackApiError("files.download", this.failDownload);
    const bytes = this.files.get(url);
    if (!bytes) throw new SlackApiError("files.download", "http_404");
    if (bytes.length > max_bytes) throw new SlackApiError("files.download", "too_large");
    return bytes;
  }

  /** The factory's messages in one thread. */
  thread(thread_ts: string, channel = CHANNEL): FakeMessage[] {
    return this.messages.filter((m) => m.channel === channel && m.thread_ts === thread_ts);
  }
  /** The action IDs of a message's buttons. */
  static buttons(m: FakeMessage): string[] {
    const actions = (m.blocks ?? []).find((b) => (b as { type: string }).type === "actions") as { elements: { action_id: string }[] } | undefined;
    return actions?.elements.map((e) => e.action_id) ?? [];
  }
}

/**
 * Socket Mode as the source sees it: every connection gets each envelope not acked yet (Slack redelivers
 * unacked envelopes on a new connection). `acks` are envelope IDs in the order the source sent them.
 */
export class FakeSocket {
  pending: { id: string; raw: string }[] = [];
  acks: string[] = [];
  connections = 0;
  open = 0;
  urls: string[] = [];
  /** While true, acks are lost on the way (the connection is dying): Slack keeps the envelope and redelivers it. */
  loseAcks = false;
  private wake: (() => void)[] = [];
  private current: { ended: boolean } | null = null;

  push(envelope: Record<string, unknown>): void {
    this.pending.push({ id: String(envelope.envelope_id), raw: JSON.stringify(envelope) });
    this.notify();
  }
  /** Ends the open connection, like a network drop. */
  drop(): void {
    if (this.current) this.current.ended = true;
    this.notify();
  }

  readonly connect: SocketConnector = async (url, signal) => {
    this.connections++;
    this.urls.push(url);
    const conn = { ended: false };
    this.current = conn;
    this.open++;
    const sent = new Set<string>();
    const self = this;
    async function* frames(): AsyncGenerator<string> {
      try {
        while (!signal.aborted && !conn.ended) {
          const d = self.pending.find((p) => !sent.has(p.id + p.raw) && !self.acks.includes(p.id));
          if (!d) {
            await new Promise<void>((r) => {
              self.wake.push(r);
              signal.addEventListener("abort", () => r(), { once: true });
            });
            continue;
          }
          sent.add(d.id + d.raw);
          yield d.raw;
        }
      } finally {
        self.open--;
      }
    }
    const c: SocketConnection = {
      messages: frames(),
      send: (data) => {
        if (conn.ended || this.loseAcks) return; // an ack on a dead connection is lost, as on Slack
        const id = (JSON.parse(data) as { envelope_id: string }).envelope_id;
        this.acks.push(id);
        this.pending = this.pending.filter((p) => p.id !== id);
      },
      close: () => {
        conn.ended = true;
        this.notify();
      },
    };
    return c;
  };

  private notify(): void {
    const w = this.wake;
    this.wake = [];
    for (const f of w) f();
  }
}

let seq = 0;
const nextId = (p: string) => `${p}${(++seq).toString(36).toUpperCase().padStart(6, "0")}`;

/** An Events API envelope. */
export function eventEnvelope(event: Record<string, unknown>, event_id = nextId("Ev0"), envelope_id = nextId("env-")): Record<string, unknown> {
  return { type: "events_api", envelope_id, payload: { team_id: TEAM, event_id, event: { channel: CHANNEL, ...event } } };
}

/** A mention of the bot: `app_mention`, as Slack sends it. */
export function mention(ts: string, text: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "app_mention", user: "U0ALICE", ts, text: `<@${BOT}> ${text}`, ...over };
}

/** A 1×1 png's first bytes: enough for the type check. */
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** An image file on a message event, as Slack names it; `url_private_download` on files.slack.com unless given. */
export function slackFile(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: `${id}.png`, mimetype: "image/png", filetype: "png", size: PNG.length, url_private: `https://files.slack.com/files-pri/${TEAM}-${id}/${id}.png`, url_private_download: `https://files.slack.com/files-pri/${TEAM}-${id}/download/${id}.png`, ...over };
}

/** A plain channel message (`message.channels`). */
export function message(ts: string, text: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "message", user: "U0ALICE", ts, text, ...over };
}

/** A button press (`block_actions`) on a message in thread `thread_ts`, with its `trigger_id`. */
export function press(thread_ts: string, action_id: string, value: string, user = "U0ALICE", action_ts = `${1800000100 + ++seq}.000001`): Record<string, unknown> {
  return {
    type: "interactive",
    envelope_id: nextId("env-"),
    payload: {
      type: "block_actions",
      trigger_id: `trigger-${action_ts}`,
      user: { id: user, name: "display-name-never-read", team_id: TEAM },
      team: { id: TEAM, domain: "fake-workspace" },
      channel: { id: CHANNEL, name: "channel-name-never-read" },
      container: { type: "message", channel_id: CHANNEL, thread_ts },
      message: { ts: "1800000000.999999", thread_ts },
      actions: [{ action_id, value, action_ts, type: "button" }],
    },
  };
}

/**
 * A button press (`block_actions`) inside an open modal `view` (its ID, callback ID and private_metadata), as Slack
 * sends it: no channel and no message, the view and its trigger_id instead.
 */
export function modalPress(view: { id: string; callback_id: string; private_metadata: string }, action_id: string, value: string, user = "U0ALICE", action_ts = `${1800000100 + ++seq}.000001`): Record<string, unknown> {
  return {
    type: "interactive",
    envelope_id: nextId("env-"),
    payload: {
      type: "block_actions",
      trigger_id: `trigger-${action_ts}`,
      user: { id: user, name: "display-name-never-read", team_id: TEAM },
      team: { id: TEAM, domain: "fake-workspace" },
      container: { type: "view", view_id: view.id },
      view: { ...view, type: "modal", root_view_id: view.id },
      actions: [{ action_id, value, action_ts, type: "button" }],
    },
  };
}

/**
 * A modal submit (`view_submission`): `values` maps each input block ID to its text, as Slack nests it under the
 * block and its one element's action ID.
 */
export function submission(view: { id: string; callback_id: string; private_metadata: string; root_view_id?: string }, values: Record<string, string>, user = "U0ALICE"): Record<string, unknown> {
  const state = Object.fromEntries(Object.entries(values).map(([block, value]) => [block, { answer: { type: "plain_text_input", value } }]));
  return {
    type: "interactive",
    envelope_id: nextId("env-"),
    payload: {
      type: "view_submission",
      user: { id: user, name: "display-name-never-read", team_id: TEAM },
      team: { id: TEAM, domain: "fake-workspace" },
      view: { ...view, type: "modal", state: { values: state } },
    },
  };
}

/** Not shaped like any token the scanner's patterns know: it is caught only as a known secret value. */
export const FAKE_GITHUB_TOKEN = "fake-github-token-for-the-leak-test-0001";

/**
 * The forge's auth plugin, for GitHub identities only: Slack accounts are judged by the local auth plugin over the
 * store's links and local users (setup links U0ALICE to github:1, the owner, and U0BOB to github:2, a requester).
 */
export class SlackAuth implements AuthProvider {
  calls: { user_id: string; action: AuthAction }[] = [];
  denyAll = false;
  async resolve(identity: ExternalIdentity): Promise<Principal | null> {
    const links: Record<string, string> = { U0ALICE: "github:1", U0BOB: "github:2" };
    const user = identity.provider === "slack" ? links[identity.subject] : `github:${identity.subject}`;
    return user ? { user_id: user as UserId } : null;
  }
  async authorize(p: Principal, action: AuthAction): Promise<AuthDecision> {
    this.calls.push({ user_id: p.user_id, action });
    if (this.denyAll) return { allow: false, reason: "denied" };
    if (action === "submit_work" || p.user_id === "github:1") return { allow: true };
    return { allow: false, reason: "no_role" };
  }
}

/** Reads a top-level mention as a work request; proposes `/approve` on the first open item listed for any plain reply. */
export class ApproveLLM implements LLMProvider {
  async complete(req: LLMRequest): Promise<LLMResponse> {
    const label = classifierAnswer(req);
    if (label) return label;
    const id = /"id":"([^"]+)"/.exec(req.messages[0]!.content)?.[1] ?? "";
    const parsed = req.messages[0]!.content.includes(TOP_LEVEL_FACT)
      ? { kind: "request", entries: [], text: "" }
      : { kind: "commands", entries: [{ item: id, command: "approve", args: "" }], text: "" };
    return { text: JSON.stringify(parsed), parsed, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } };
  }
}

const running: { ac: AbortController; done: Promise<void> }[] = [];

/** Stops every listener `setup` started; each slack-source test file runs it in its own afterEach. */
export async function stopListeners(): Promise<void> {
  for (const r of running.splice(0)) {
    r.ac.abort();
    await r.done;
  }
}

export async function setup(opts: { store?: (s: FactoryStore) => FactoryStore; channels?: string[]; llm?: LLMProvider; dashboard_url?: string; notify_channel?: string } = {}) {
  const clock = new FakeClock();
  const { store: real } = await newStore(clock);
  const store = opts.store ? opts.store(real) : real;
  const api = new FakeSlackApi();
  const socket = new FakeSocket();
  const log = recordingLog();
  const scanner = new PatternEgressScanner(async () => [FAKE_GITHUB_TOKEN]);
  const repo = { owner: "o", name: "r" };
  // `settings list|history` from Slack: the CLI's own reads (slack.plugin.ts builds the same over the config file).
  const settings = async (args: readonly string[]) => {
    const a = parseSettingsArgs(args);
    if ("error" in a) return { ok: false, lines: [a.error] };
    return runSettings({ store: real, base: { file: {}, layers: config.settings }, repo, resolveProject: () => Promise.reject(new Error("no")), actor: "" }, a);
  };
  // slack.dashboard_url and slack.notify_channel as slack.plugin.ts passes them: absent unless the test sets them.
  const optional = { ...(opts.dashboard_url ? { dashboard_url: opts.dashboard_url } : {}), ...(opts.notify_channel ? { notify_channel: opts.notify_channel } : {}) };
  const slack = new SlackSource({ api, connect: socket.connect, channels: opts.channels ?? [CHANNEL], scanner, store, auth: new OwnerAuth(store), repo, log, settings, ...optional });
  const gh = new FakeSource();
  const forge = new FakeForge(gh);
  const auth = new SlackAuth();
  // Slack users: U0ALICE is linked to github:1 (the local owner: may approve), U0BOB to github:2 (no role: never
  // allowed to approve), anyone else is not linked.
  for (const [user, account] of [["github:1", "U0ALICE"], ["github:2", "U0BOB"]] as const) {
    await real.createLinkCode(user as UserId, `code-${account}`);
    await real.redeemLinkCode(`code-${account}`, { provider: "slack", subject: account });
  }
  await real.claimOwner("github:1" as UserId);
  const controller = new ControllerRole({
    store: real, sources: [gh, slack], forge, auth: new OwnerAuth(real), clock, config, log, scanner, llm: opts.llm ?? new ApproveLLM(),
  });
  const ac = new AbortController();
  const listener = new Listener({ store, source: slack, clock, config, log: silentLike(log), owner: "replica-a" });
  const done = listener.run(ac.signal);
  running.push({ ac, done });
  return { clock, store: real, api, socket, log, slack, gh, forge, auth, controller, scanner };
}

/** The listener's own lines go to the same recorder, so the "nothing names a person" checks see them too. */
function silentLike(log: Logger): Logger {
  return log;
}

export type F = Awaited<ReturnType<typeof setup>>;

/** Pushes envelopes, waits until each is acked (stored or dropped), then lets the controller read the inbox. */
export async function deliver(f: F, ...envelopes: Record<string, unknown>[]): Promise<void> {
  for (const e of envelopes) f.socket.push(e);
  const ids = envelopes.map((e) => String(e.envelope_id));
  await waitFor(() => ids.every((id) => f.socket.acks.includes(id)), "acks");
  await f.controller.tickIntake();
}

/** Waits for `cond`, moving the fake clock a second at a time so the listener's reconnect backoff can pass. */
export async function untilAdvancing(f: F, cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    f.clock.advance(1_000);
    for (let j = 0; j < 20; j++) await new Promise((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const sourceId = (ts: string) => slackSourceId({ team: TEAM, channel: CHANNEL, thread_ts: ts });
export const itemOf = (f: F, ts: string) => f.store.getWorkItemBySource("slack_thread", sourceId(ts));

/** Finishes every queued run of `kind` with `data`, then lets the controller apply them. */
export async function finishAll(f: F, kind: "triage" | "implement" | "review", data: Record<string, unknown>): Promise<void> {
  for (;;) {
    const run = await claimNext(f.store, f.clock, w1, [kind]);
    if (!run) break;
    await f.store.completeRun(run.id, run.lease!.token, { status: "succeeded", summary: "s", data });
  }
  await f.controller.tickRuns();
}

/**
 * A top-level mention made an item: the mention gets its reply, then `user` presses its Make this a task button
 * (design 04-gate-commands, "a mention creates an item only on a press").
 */
export async function requested(f: F, ts: string, text: string, over: Record<string, unknown> = {}): Promise<void> {
  await deliver(f, eventEnvelope(mention(ts, text, over)));
  await deliver(f, press(ts, ACTION_MAKE_TASK, text, typeof over.user === "string" ? over.user : "U0ALICE"));
}

/** The factory's messages in a thread after the item exists: the mention's reply and the "Task created" line left out. */
export const itemThread = (f: F, ts: string) => f.api.thread(ts).slice(2);

/** A mention that became an item, triaged: its spec is waiting in the thread. */
export async function specPending(f: F, ts = "1800000001.000100", spec: Record<string, unknown> = triageSpec): Promise<WorkItem> {
  await requested(f, ts, "please add a scope gate");
  await finishAll(f, "triage", { spec });
  const item = (await itemOf(f, ts))!;
  expect(item.blocked_reason).toBe("spec_pending");
  return item;
}

export const fields = (it: WorkItem | null) => it && { stage: it.stage, blocked_on: it.blocked_on, blocked_reason: it.blocked_reason };

export function fakeSecret(name: SecretName, v: string): Secret {
  return { name, reveal: () => v, toString: () => "[secret]", toJSON: () => "[secret]" };
}
