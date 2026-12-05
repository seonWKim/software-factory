// The `slack` source plugin's edges (issue #109): its config block, its secrets and the Web API client.
// The end-to-end behaviour is in tests/slack-source.test.ts.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkConfigKeys } from "../src/config-keys.js"; import { ConfigKeyError } from "../src/shared/config-errors.js";
import { commandFooter } from "../src/shared/commands.js";
import type { Secret, SecretName, SecretStore } from "../src/shared/secret-store.js";
import { HttpSlackApi, SlackApiError, type FetchFn } from "../src/impl/source/slack-api.js";
import { slackConfig, slackConfigProblems } from "../src/impl/source/slack-config.js";
import { footerCommands, proposalButtons, renderComment, toMrkdwn } from "../src/impl/source/slack-format.js";
import { interpretReply } from "../src/core/interpret.js";
import { SlackSource, type SlackSourceDeps } from "../src/impl/source/slack-source.js";
import slackPlugin from "../src/impl/source/slack.plugin.js";
import { REGISTRY } from "../src/plugins.js";
import { cleanScanner, recordingLog } from "./helpers/fakes/config.js";
import { BOT, CHANNEL, FakeSocket, eventEnvelope, mention } from "./helpers/slack.js";

const REPO = { owner: "o", name: "r" };
const REAL = JSON.parse(readFileSync(join(import.meta.dirname, "..", "factory.config.json"), "utf8")) as Record<string, unknown>;

/** Obvious fakes, not shaped like real Slack or GitHub tokens. */
const VALUES: Record<string, string> = {
  SLACK_BOT_TOKEN: "test-slack-bot-credential-value",
  SLACK_APP_TOKEN: "test-slack-app-credential-value",
  GITHUB_TOKEN: "test-github-credential-value",
};

/** Records every name read. */
class RecordingSecrets implements SecretStore {
  reads: string[] = [];
  async get(name: SecretName): Promise<Secret | null> {
    this.reads.push(name);
    const v = VALUES[name];
    return v === undefined ? null : { name, reveal: () => v, toString: () => "[secret]", toJSON: () => "[secret]" };
  }
  async valuesForScan(): Promise<readonly string[]> {
    return Object.values(VALUES);
  }
}

/** A fake slack.com: answers each method (an HTTP status and headers per method in `http`), records requests. */
function fakeFetch(answers: Record<string, unknown> = {}, http: Record<string, { status: number; headers?: Record<string, string> }> = {}) {
  const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fn: FetchFn = async (url, init) => {
    requests.push({ url, headers: init.headers, body: init.body });
    const method = url.split("/").at(-1)!;
    const defaults: Record<string, unknown> = {
      "auth.test": { ok: true, team_id: "T0TEAM", user_id: BOT },
      "apps.connections.open": { ok: true, url: "wss://socket.fake.test/link" },
      "chat.postMessage": { ok: true, ts: "1800000000.000001" },
      "chat.update": { ok: true },
      "conversations.replies": { ok: true, messages: [] },
      "views.open": { ok: true },
      "views.update": { ok: true },
      "views.push": { ok: true },
    };
    const headers = http[method]?.headers ?? {};
    return { status: http[method]?.status ?? 200, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, json: async () => answers[method] ?? defaults[method] };
  };
  return { fn, requests };
}

describe("slack config block", () => {
  it("is validated at startup: an unknown key in the block fails, naming it", () => {
    expect(() => checkConfigKeys({ ...REAL, slack: { channels: [CHANNEL], channel: "x" } })).toThrow(ConfigKeyError);
    expect(() => checkConfigKeys({ ...REAL, slack: { channels: [CHANNEL], channel: "x" } })).toThrow(/unknown config key "channel" at slack\.channel/);
    expect(() => checkConfigKeys({ ...REAL, slack: { channels: [CHANNEL] } })).not.toThrow();
  });

  it("takes channel IDs only, a non-empty list without repeats", () => {
    expect(slackConfigProblems({ slack: { channels: ["#general"] } })[0]).toMatch(/not a Slack channel ID/);
    expect(slackConfigProblems({ slack: { channels: [] } })[0]).toMatch(/non-empty/);
    expect(slackConfigProblems({ slack: {} })[0]).toMatch(/required/);
    expect(slackConfigProblems({ slack: { channels: [CHANNEL, CHANNEL] } })).toEqual(["slack.channels lists the same channel twice"]);
    expect(slackConfigProblems({ slack: { channels: [CHANNEL, "G0PRIVATE1"] } })).toEqual([]);
    expect(slackConfigProblems({})).toEqual([]);
    expect(() => checkConfigKeys({ ...REAL, slack: { channels: ["general"] } })).toThrow(/slack\.channels\[0\]/);
  });

  it("is required once the plugin is selected", () => {
    expect(() => slackConfig({})).toThrow(/no "slack" block/);
    expect(slackConfig({ slack: { channels: [CHANNEL] } })).toEqual({ channels: [CHANNEL] });
  });

  it("takes an optional https slack.dashboard_url; a bad value fails at load, naming the key", () => {
    expect(() => checkConfigKeys({ ...REAL, slack: { channels: [CHANNEL], dashboard_url: "https://factory.example.com" } })).not.toThrow();
    for (const bad of ["http://factory.example.com", "factory.example.com", 42]) {
      expect(() => checkConfigKeys({ ...REAL, slack: { channels: [CHANNEL], dashboard_url: bad } })).toThrow(/slack\.dashboard_url must be an https URL/);
    }
    expect(slackConfig({ slack: { channels: [CHANNEL], dashboard_url: "https://factory.example.com" } })).toEqual({ channels: [CHANNEL], dashboard_url: "https://factory.example.com" });
  });

  it("passes slack.dashboard_url to the source when set; without it none, never the local dashboard on ui.port", async () => {
    const base = (file: Record<string, unknown>) => {
      const source = slackPlugin.create({ loaded: { file }, secrets: new RecordingSecrets(), scanner: cleanScanner, store: {}, repo: REPO, log: recordingLog() } as never);
      return (source as SlackSource).d.dashboard_url;
    };
    expect(base({ slack: { channels: [CHANNEL], dashboard_url: "https://factory.example.com" }, ui: { port: 5555 } })).toBe("https://factory.example.com");
    expect(base({ slack: { channels: [CHANNEL] }, ui: { port: 5555 } })).toBeUndefined();
    expect(base({ slack: { channels: [CHANNEL] } })).toBeUndefined();
  });

  it("a config that selects slack without the block fails when the plugin is built", () => {
    const { slack: _, ...withoutBlock } = REAL;
    const ctx = { loaded: { file: withoutBlock } } as never;
    expect(() => slackPlugin.create(ctx)).toThrow(/no "slack" block/);
  });
});

describe("slack app manifest", () => {
  const ROOT = join(import.meta.dirname, "..");
  const manifest = JSON.parse(readFileSync(join(ROOT, "slack", "manifest.json"), "utf8")) as {
    oauth_config: { scopes: { bot: string[] } };
    settings: { event_subscriptions: { bot_events: string[] } };
  };
  const scopes = manifest.oauth_config.scopes.bot;
  const events = manifest.settings.event_subscriptions.bot_events;
  const doc = readFileSync(join(ROOT, "docs", "slack-setup.md"), "utf8");
  /** The distinct backticked names on the doc's "**label:**" line that match `shape` (a scope has a colon, an event does not need one). */
  const docList = (label: string, shape: RegExp) =>
    [...new Set([...(doc.split("\n").find((l) => l.includes(`**${label}:**`)) ?? "").matchAll(/`([a-z_.:]+)`/g)].map((m) => m[1]!))].filter((n) => shape.test(n));

  it("asks for the private-channel scope and event, beside the public-channel ones", () => {
    expect(scopes).toEqual(expect.arrayContaining(["app_mentions:read", "channels:history", "groups:history", "chat:write"]));
    expect(events).toEqual(expect.arrayContaining(["app_mention", "message.channels", "message.groups"]));
  });

  it("the setup doc lists the same scopes and events", () => {
    expect([...docList("Bot scopes", /^[a-z_]+:[a-z_]+$/)].sort()).toEqual([...scopes].sort());
    expect([...docList("Events", /^[a-z_.]+$/)].sort()).toEqual([...events].sort());
  });
});

describe("slack source and private channels", () => {
  const PRIVATE = "G0PRIVATE1";
  const me = { team_id: "T0TEAM", user_id: BOT };
  const thread = "1800000000.000100";
  const source = (store: { getWorkItemBySource: () => Promise<unknown>; recordItemMessage?: (m: unknown) => Promise<unknown> }) =>
    new SlackSource({
      api: {} as never, connect: (() => { throw new Error("not used"); }) as never, channels: [CHANNEL, PRIVATE],
      scanner: cleanScanner, store: { recordItemMessage: async () => {}, ...store } as never, auth: {} as never, repo: REPO, log: recordingLog(),
    });
  /** The event from a channel, with the channel ID swapped out so two channels' events compare equal. */
  const from = async (s: SlackSource, channel: string, ev: Record<string, unknown>) =>
    JSON.parse(JSON.stringify(await s.toEvent(eventEnvelope({ ...ev, channel }, "Ev0SAME", "env-same"), me)).replaceAll(channel, "<channel>"));

  it("a mention in a listed G… channel is taken like one in a listed C… channel", async () => {
    const s = source({ getWorkItemBySource: async () => null });
    const ev = mention("1800000000.000200", "please fix the build");
    const priv = await from(s, PRIVATE, ev);
    expect(priv).toMatchObject({ event: { kind: "item_requested" } });
    expect(priv).toEqual(await from(s, CHANNEL, ev));
    expect(await s.toEvent(eventEnvelope({ ...ev, channel: "G0UNLISTED" }), me)).toBeNull();
  });

  it("a message reply in a work item's thread in a listed G… channel is taken like one in a C… channel", async () => {
    // Since #480 a reply in an item's thread is kept on the item's thread first; both channels keep the same entry.
    const kept: unknown[] = [];
    const s = source({ getWorkItemBySource: async () => ({ id: "wi_1" }), recordItemMessage: async (m: unknown) => { kept.push(m); } });
    const ev = { type: "message", user: "U0ALICE", ts: "1800000000.000300", thread_ts: thread, text: "looks good to me" };
    const priv = await from(s, PRIVATE, ev);
    expect(priv).toMatchObject({ event: { kind: "plain_comment" } });
    expect(priv).toEqual(await from(s, CHANNEL, ev));
    const entry = { work_item_id: "wi_1", marker: "slack:1800000000.000300", body: "looks good to me", actor: "slack:U0ALICE" };
    expect(kept).toEqual([entry, entry]);
  });
});

describe("slack plugin secrets", () => {
  it("declares exactly SLACK_APP_TOKEN and SLACK_BOT_TOKEN, each with a one-line purpose", () => {
    expect(REGISTRY.source.secrets.slack!.map((d) => d.name).sort()).toEqual(["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]);
    for (const d of REGISTRY.source.secrets.slack!) expect(d.purpose).toMatch(/^[^\n]+$/);
    expect(slackPlugin.secrets!.map((d) => d.name)).not.toContain("GITHUB_TOKEN");
  });

  it("reads only its two Slack tokens, never GITHUB_TOKEN or another GitHub credential", async () => {
    const secrets = new RecordingSecrets();
    const { fn, requests } = fakeFetch();
    const api = new HttpSlackApi(secrets, fn);
    await api.identity();
    await api.openSocketUrl();
    await api.postMessage({ channel: CHANNEL, thread_ts: "1800000000.000001", text: "hi" });
    await api.updateMessage({ channel: CHANNEL, ts: "1800000000.000002", text: "hi" });
    await api.threadReplies(CHANNEL, "1800000000.000001");
    await api.openView("trigger-1", { type: "modal" });
    await api.updateView("V0ITEM", { type: "modal" });
    await api.pushView("trigger-2", { type: "modal" });
    expect([...new Set(secrets.reads)].sort()).toEqual(["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"]);
    expect(requests.every((r) => r.url.startsWith("https://slack.com/api/"))).toBe(true);
    // The app token opens the socket and nothing else; the bot token does the rest.
    const byToken = (v: string) => requests.filter((r) => r.headers.authorization === `Bearer ${v}`).map((r) => r.url.split("/").at(-1));
    expect(byToken(VALUES.SLACK_APP_TOKEN!)).toEqual(["apps.connections.open"]);
    expect(byToken(VALUES.SLACK_BOT_TOKEN!)).toEqual(["auth.test", "chat.postMessage", "chat.update", "conversations.replies", "views.open", "views.update", "views.push"]);
    // views.open and views.push send the press's trigger_id and the view as JSON; views.update the open view's ID.
    expect(JSON.parse(requests.find((r) => r.url.endsWith("/views.open"))!.body)).toEqual({ trigger_id: "trigger-1", view: { type: "modal" } });
    expect(JSON.parse(requests.find((r) => r.url.endsWith("/views.update"))!.body)).toEqual({ view_id: "V0ITEM", view: { type: "modal" } });
    expect(JSON.parse(requests.find((r) => r.url.endsWith("/views.push"))!.body)).toEqual({ trigger_id: "trigger-2", view: { type: "modal" } });
    expect(JSON.stringify(requests)).not.toContain(VALUES.GITHUB_TOKEN);
  });

  it("neither Slack token appears in a request body, an error, an event, a log line or a posted message", async () => {
    const secrets = new RecordingSecrets();
    const { fn, requests } = fakeFetch({ "chat.update": { ok: false, error: `bad ${VALUES.SLACK_BOT_TOKEN}` } });
    const api = new HttpSlackApi(secrets, fn);
    const err = await api.updateMessage({ channel: CHANNEL, ts: "1.2", text: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SlackApiError);
    expect((err as Error).message).toBe("slack chat.update failed: unknown_error");

    const log = recordingLog();
    const socket = new FakeSocket();
    const source = new SlackSource({
      api, connect: socket.connect, channels: [CHANNEL], scanner: cleanScanner, auth: {} as never, store: {
        getWorkItemBySource: async () => null,
        recordItemMessage: async () => { throw new Error("no item: nothing to record"); },
        getPostedComment: async () => null,
        recordPostedComment: async () => {},
      } as unknown as SlackSourceDeps["store"], repo: REPO, log,
    });
    socket.push(eventEnvelope(mention("1800000001.000100", "hello")));
    const ac = new AbortController();
    const iter = source.subscribe(ac.signal)[Symbol.asyncIterator]();
    const first = await iter.next();
    await first.value!.ack();
    ac.abort();
    await iter.return?.(undefined);
    await source.postComment(first.value!.event.kind === "item_requested" ? first.value!.event.source : (null as never), "hello there", "<!-- m -->");
    const outside = JSON.stringify([first.value!.event, first.value!.dedupe_key, log.lines, socket.urls, requests.map((r) => r.body)]);
    for (const v of [VALUES.SLACK_BOT_TOKEN!, VALUES.SLACK_APP_TOKEN!]) expect(outside).not.toContain(v);
    expect(socket.acks).toHaveLength(1);
  });

  const NOW = Date.parse("2026-11-10T00:00:00Z");
  const failure = (api: HttpSlackApi): Promise<SlackApiError> =>
    api.postMessage({ channel: CHANNEL, thread_ts: "1.2", text: "x" }).then(() => { throw new Error("expected a failure"); }, (e: unknown) => e as SlackApiError);

  it("a 429 carries status 429 and waits until its Retry-After, after the injected now; the message names only the method and the code", async () => {
    const api = new HttpSlackApi(new RecordingSecrets(), fakeFetch({}, { "chat.postMessage": { status: 429, headers: { "retry-after": "7" } } }).fn, undefined, () => NOW);
    const err = await failure(api);
    expect(err).toBeInstanceOf(SlackApiError);
    expect(err).toMatchObject({ status: 429, wait_until: new Date(NOW + 7000).toISOString() });
    expect(err.message).toBe("slack chat.postMessage failed: rate_limited");
  });

  it("a 429 with no Retry-After carries status 429 and no wait", async () => {
    const api = new HttpSlackApi(new RecordingSecrets(), fakeFetch({}, { "chat.postMessage": { status: 429 } }).fn, undefined, () => NOW);
    const err = await failure(api);
    expect(err.status).toBe(429);
    expect(err.wait_until).toBeUndefined();
  });

  it("channel_not_found is a 404 and not_in_channel a 403; token errors carry no status", async () => {
    const statusOf = async (error: string) =>
      (await failure(new HttpSlackApi(new RecordingSecrets(), fakeFetch({ "chat.postMessage": { ok: false, error } }).fn))).status;
    expect(await statusOf("channel_not_found")).toBe(404);
    expect(await statusOf("not_in_channel")).toBe(403);
    expect(await statusOf("invalid_auth")).toBeUndefined();
    expect(await statusOf("token_revoked")).toBeUndefined();
    expect(await statusOf("constructor")).toBeUndefined();
  });

  it("a missing token fails the call with the secret's name only", async () => {
    const api = new HttpSlackApi({ get: async () => null }, fakeFetch().fn);
    await expect(api.identity()).rejects.toThrow("slack auth.test failed: missing_secret_slack_bot_token");
  });
});

describe("slack message format", () => {
  it("turns Markdown into mrkdwn: markers dropped, bold, headings, links, bullets, PR links", () => {
    const md = "<!-- factory:spec:x -->\n## Factory spec\n**Done** when [docs](https://e.test/d) say so.\n- one <two> & three\nPR #42 is open.\n```\na < b\n```";
    expect(toMrkdwn(md, REPO)).toBe(
      "*Factory spec*\n*Done* when <https://e.test/d|docs> say so.\n• one &lt;two&gt; &amp; three\n<https://github.com/o/r/pull/42|PR #42> is open.\n```\na &lt; b\n```",
    );
  });

  it("a folded <details> block becomes its summary as a bold line, with no HTML tag left as text", () => {
    const md = ["### Done when", "- a", "", "<details><summary>2 more criteria</summary>", "", "- b", "- c", "", "</details>", "", "```", "<details>", "```"].join("\n");
    expect(toMrkdwn(md, REPO)).toBe("*Done when*\n• a\n\n*2 more criteria*\n\n• b\n• c\n\n```\n&lt;details&gt;\n```");
  });

  it("buttons come from the footer the command table builds, for the commands that take no text", () => {
    const footer = commandFooter({ phase: "spec_pending", has_pr: false });
    expect(footerCommands(`Spec\n\n${footer}`)).toEqual(["approve", "help"]);
    expect(footerCommands(commandFooter({ phase: "failed_run", has_pr: false }))).toEqual(["retry", "help"]);
    expect(footerCommands("no footer")).toEqual([]);
    const r = renderComment(`Spec\n\n${footer}`, REPO, BOT);
    expect(JSON.stringify(r.blocks.at(-1))).toContain('"action_id":"sf_cmd:approve"');
  });

  it("a stored proposal's reply gets one button per command, Confirm all and Cancel; its values name only the proposal and index", () => {
    const item = { id: "wi_1" as never, number: 566, title: "T", state: { phase: "spec_pending" as const, has_pr: false }, ref: "o/r#566", link: "" };
    const r = { kind: "commands" as const, proposals: [{ item, command: "approve" as const, args: "ship it" }, { item, command: "reject" as const, args: "no" }] };
    const rendered = renderComment(interpretReply(r, "prop_abc")!, REPO, BOT);
    const actions = rendered.blocks.at(-1) as { type: string; elements: unknown[] };
    expect(actions.type).toBe("actions");
    expect(actions.elements).toEqual(proposalButtons("prop_abc", ["approve", "reject"]));
    expect(actions.elements.map((b) => (b as { value: string }).value)).toEqual(["prop_abc:0", "prop_abc:1", "prop_abc", "prop_abc"]);
    expect(JSON.stringify(rendered.blocks)).toContain("/approve ship it");
    // The hidden marker is not shown as text.
    expect(JSON.stringify(rendered.blocks)).not.toContain("factory:proposal");
  });

  it("a reply with no stored proposal (a question, or one not stored) is plain text: no Confirm, no Cancel, no buttons", () => {
    const item = { id: "wi_1" as never, number: 566, title: "T", state: { phase: "spec_pending" as const, has_pr: false }, ref: "o/r#566", link: "" };
    const p = { item, command: "approve" as const, args: "ship it" };
    for (const body of [interpretReply({ kind: "commands", proposals: [p] })!, interpretReply({ kind: "question", readings: [p, { ...p, args: "" }] })!]) {
      const r = renderComment(body, REPO, BOT);
      expect(r.blocks.every((b) => (b as { type: string }).type === "section")).toBe(true);
      expect(JSON.stringify(r.blocks)).not.toMatch(/sf_confirm|sf_cancel|sf_proposal|"button"/);
    }
  });

  it("splits a long message into sections Slack accepts", () => {
    const r = renderComment(Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n"), REPO, BOT);
    const sections = r.blocks.filter((b) => (b as { type: string }).type === "section") as { text: { text: string } }[];
    expect(sections.length).toBeGreaterThan(1);
    expect(sections.every((s) => s.text.text.length <= 3000)).toBe(true);
  });
});
