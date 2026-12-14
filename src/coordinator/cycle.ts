// The coordinator cycle (design 05-coordinator). At each controller tick, while the `coordinator` setting is on: when
// the stored due time has passed, the replica that holds the `coordinator` store lease (a sync lease row) and moves the
// due time on by one conditional update runs one cycle. The cycle asks the coordinator agent what to do with the items
// waiting for a merge, checks every answer in code, carries out a merge only through the existing local merge, and
// stores one record per action. The agent's answer never widens what the cycle may do: only local items of tier 1 to 3
// (never 4), and only up to `auto_merge_max_tier`, are merged. Before the agent call two gates (design 05-coordinator, 06-spend):
// with no item waiting for a merge, or with today's coordinator spend at `spend.coordinator_daily_usd`, the cycle
// stores one skipped record and calls nothing; at the limit it also raises the day's one owner question. A cycle that
// calls the agent stores one `coordinator` spend row and one Activity record with its cost.

import { coordinatorLimitAlert, uncountedCycles } from "../core/alarms.js";
import { errorText, type Logger } from "../shared/log.js";
import type { CoordinatorPorts } from "../core/controller-deps.js";
import type { StoreLease } from "../core/lease.js";
import { COORDINATOR_LIMIT_KEY, usd, utcDay } from "../core/spend.js";
import type { WorkItem, WorkItemId } from "../shared/types.js";
import { pendingOwnerLine, postToThread, threadLine } from "../core/factory-thread.js";
import { FACTORY_THREAD } from "../shared/stores/chat.js";
import type { ChatMessageRecord, FactoryStore } from "../interfaces/factory-store.js";
import { type ActionOutcome, type CoordinatorAction, type CoordinatorStore, type DaySpend } from "./store.js";

/** How often a cycle is due (owner answer 3). */
export const CYCLE_MS = 15 * 60_000;
/** The first tier the coordinator never merges, whatever `auto_merge_max_tier` is (owner answer 2, changed 2026-12-13). */
const NEVER_MERGED_TIER = 4;
/** The store lease of the cycle: a row in the sync leases, so no new lease table. */
export const COORDINATOR_LEASE = "coordinator";
/** The one command the cycle carries out; `skip` records a decision to leave an item as it is. */
export const MERGE = "merge";
export const SKIP = "skip";
/** The command of a record about the whole cycle (its agent call failed, or a gate skipped it). */
export const CYCLE = "cycle";
/** The reason of a cycle skipped because no item waits for a merge. */
export const NOTHING_TO_DO = "nothing to do: no item is waiting for a merge";

/** One action as the agent proposes it. */
export interface ProposedAction {
  command: string;
  work_item_id: string | null;
  reason: string;
}

/** What one agent call answered: its status, its proposed actions and where its transcript is stored. */
interface AgentCycle {
  status: string;
  actions: readonly ProposedAction[];
  transcript_link: string | null;
  /** The run's cost in USD from the runner's own report; null when it gave none or no model was called. */
  cost_usd: number | null;
  /** The run's input plus output tokens. */
  tokens: number;
  error?: string;
}

/** One call of the coordinator agent on the items waiting for a merge. */
export type CoordinatorAgent = (i: { cycle_id: string; items: readonly WorkItem[] }) => Promise<AgentCycle>;

/** The commands the coordinator takes in the Factory thread, each through the capability the CLI calls (design 05-coordinator); any other is refused. */
export const COORDINATOR_COMMANDS: readonly string[] = ["approve", "revise", "retry", "merge", "hold", "reject", "task create"];
const PAST: Readonly<Record<string, string>> = { approve: "approved", revise: "asked a revision of", retry: "retried", merge: "requested the merge of", hold: "held", reject: "rejected" };

/** Why `command` is refused in the Factory thread, or null when it is one of COORDINATOR_COMMANDS. */
export const commandRefusal = (command: string): string | null =>
  COORDINATOR_COMMANDS.includes(command) ? null : `the coordinator takes only ${COORDINATOR_COMMANDS.join(", ")}; "${command}" is not one of them`;

/** One command the chat agent proposes; `item` is an item id (a short one too), `text` a note or, for `task create`, the title. */
export interface ChatCommand { command: string; item: string | null; text: string; reason: string }
/** What one chat run answered: a reply, the commands to take and at most one question for the owner (its options are the buttons, C-047). */
export interface ChatAnswer {
  status: string; reply: string; commands: readonly ChatCommand[]; question: { text: string; options: readonly string[] } | null;
  cost_usd: number | null; tokens: number; error?: string;
}
/** One run through plugins.runner on the Factory thread's stored messages. */
export type CoordinatorChatAgent = (i: { run_id: string; history: readonly ChatMessageRecord[] }) => Promise<ChatAnswer>;

/** What the chat needs besides the cycle's parts: the thread's store and the capabilities its commands go through. */
export interface CoordinatorChatParts {
  threads: Pick<FactoryStore, "listChatMessages" | "appendChatMessages">;
  agent: CoordinatorChatAgent;
  /** The item a token names (id or short id), or undefined. */
  item(token: string): Promise<WorkItem | undefined>;
  /** The CLI's own command (`approve`, `revise`, `retry`, `hold`, `reject`) stored as an agent write; null: stored, else the refusal. */
  command(command: string, item: WorkItem, text: string, key: string): Promise<string | null>;
  /** `task create`: a local item from a title; null: created, else the refusal. */
  createTask(title: string, body: string, key: string): Promise<string | null>;
  /** The text as the UI may show it: the scanned text, or null when the scan found a secret. */
  clean(text: string): Promise<string | null>;
}

/** What compose builds: the tables, the lease and the agent. */
interface CoordinatorParts {
  store: CoordinatorStore;
  lease: StoreLease;
  agent: CoordinatorAgent;
  /** The injected Clock (compose passes the factory's); the cycle reads only its time. */
  clock: { now(): Date };
  log: Logger;
  /** The Factory thread: absent, the coordinator answers no chat. */
  chat?: CoordinatorChatParts;
}

export type TickResult =
  | { kind: "off" }
  | { kind: "not_due"; due_at: string }
  | { kind: "busy"; holder: string | null }
  | { kind: "ran"; cycle_id: string; actions: readonly CoordinatorAction[] };

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Why the cycle refuses to merge `item`, or null when it may. In code, not in the prompt: the item must be local, of
 * tier 1 to 3 (never 4), and that tier within `max_tier`, which the caller reads from config.
 */
export function mergeRefusal(item: WorkItem | undefined, max_tier: number): string | null {
  if (!item) return "the item is not waiting for a merge";
  if (item.source.type !== "local") return `the coordinator merges only local items; this one is ${item.source.type}`;
  if (item.tier === null || item.tier >= NEVER_MERGED_TIER) return `the coordinator never merges tier ${NEVER_MERGED_TIER} or an unset tier; this item is tier ${item.tier ?? "unset"}`;
  if (item.tier > max_tier) return `auto_merge_max_tier is ${max_tier}; this item is tier ${item.tier}`;
  return null;
}

export class Coordinator {
  constructor(
    private readonly p: CoordinatorParts,
    private readonly ports: CoordinatorPorts,
  ) {}

  /** One controller tick: the Factory thread's pending owner line first, then at most one cycle, and none while the switch is off, before the due time or on another replica; a ran cycle reports once to the thread. */
  async tick(): Promise<TickResult> {
    await this.chatStep().catch((err) => this.p.log.warn("the coordinator chat step failed", { error: errorText(err) }));
    const result = await this.cycleTick();
    if (result.kind === "ran") await this.report(result).catch((err) => this.p.log.warn("the coordinator report failed", { error: errorText(err) }));
    return result;
  }

  /** One message in the Factory thread for a cycle that did something: how many actions of each outcome. */
  private async report(r: Extract<TickResult, { kind: "ran" }>): Promise<void> {
    const real = r.actions.filter((a) => a.reason !== NOTHING_TO_DO);
    if (!this.p.chat || real.length === 0) return;
    const counts = new Map<string, number>();
    for (const a of real) counts.set(a.outcome, (counts.get(a.outcome) ?? 0) + 1);
    await postToThread(this.p.chat.threads, [threadLine.report(`cycle ${r.cycle_id}: ${[...counts].map(([o, n]) => `${n} ${o}`).join(", ")}`)]);
  }

  /**
   * Answers the owner's newest unanswered line in the Factory thread, once across workers: a `[run <seq>]` line is appended at the
   * next seq first, so only one worker's append is stored (the others lose it and stop). The reply, each command's progress line and
   * the question (its options are the buttons) are stored as one append; no state is kept in this process.
   */
  async chatStep(): Promise<"idle" | "lost" | "ran"> {
    const chat = this.p.chat;
    if (!chat) return "idle";
    const history = await chat.threads.listChatMessages(FACTORY_THREAD);
    const at = pendingOwnerLine(history);
    if (at === null) return "idle";
    if (!(await chat.threads.appendChatMessages(FACTORY_THREAD, [{ ...threadLine.run(at), seq: (history.at(-1)?.seq ?? -1) + 1 }]))) return "lost";
    const settings = await this.ports.settings();
    const say = (...lines: ReturnType<typeof threadLine.progress>[]) => postToThread(chat.threads, lines);
    if (!settings.on) {
      await say(threadLine.progress("the coordinator setting is off, so nothing ran; turn it on and send the message again"));
      return "ran";
    }
    const run_id = `coordinator-chat-${at}`;
    const day = utcDay(this.p.clock.now().getTime());
    if ((await this.p.store.spendOn(day)).cost_usd >= settings.daily_usd) {
      await say(threadLine.progress(`the coordinator daily limit is reached (${usd(settings.daily_usd)}); no agent call until the owner raises it or the UTC day ends`));
      return "ran";
    }
    let answer: ChatAnswer;
    try {
      answer = await chat.agent({ run_id, history: await chat.threads.listChatMessages(FACTORY_THREAD) });
    } catch (err) {
      answer = { status: "failed", reply: "", commands: [], question: null, cost_usd: null, tokens: 0, error: errorText(err) };
    }
    await this.spent(run_id, day, answer, settings.daily_usd);
    const lines: ReturnType<typeof threadLine.progress>[] = [];
    if (answer.status !== "completed") lines.push(threadLine.progress(`the coordinator run ended ${answer.status}${answer.error ? `: ${answer.error}` : ""}`));
    else {
      const reply = answer.reply.trim() === "" ? null : await chat.clean(answer.reply);
      if (reply !== null) lines.push({ role: "assistant", content: reply });
      for (const [i, c] of answer.commands.entries()) lines.push(threadLine.progress(await this.carry(chat, c, `${run_id}:${i}`, settings.max_tier)));
      const text = answer.question ? await chat.clean(answer.question.text) : null;
      if (answer.question && text !== null && answer.question.options.length > 0) lines.push(threadLine.question({ id: `q_${at}`, text, options: [...answer.question.options] }));
    }
    if (lines.length > 0) await say(...lines);
    return "ran";
  }

  /** One command of the chat agent, in code: refused unless it is one of COORDINATOR_COMMANDS; merge also passes the merge gate. The progress line says what happened. */
  private async carry(chat: CoordinatorChatParts, c: ChatCommand, key: string, max_tier: number): Promise<string> {
    const refused = (why: string) => `refused ${c.command}: ${why}`;
    const outRefusal = commandRefusal(c.command);
    if (outRefusal !== null) return refused(outRefusal);
    try {
      if (c.command === "task create") {
        if (c.text.trim() === "") return refused("a task needs a title");
        return (await chat.createTask(c.text.trim(), c.reason, key)) ?? `created a task: ${c.text.trim()}`;
      }
      const item = c.item === null ? undefined : await chat.item(c.item);
      if (!item) return refused("no such work item");
      const name = item.title ?? item.id;
      const why = c.command === MERGE ? mergeRefusal(item, max_tier) ?? await this.ports.merge(item.id, key) : await chat.command(c.command, item, c.text, key);
      return why === null ? `${PAST[c.command]} ${name}` : refused(`${name}: ${why}`);
    } catch (err) {
      return refused(errorText(err));
    }
  }

  private async cycleTick(): Promise<TickResult> {
    const settings = await this.ports.settings();
    if (!settings.on) return { kind: "off" };
    const seen = await this.p.store.dueAt();
    const now = this.p.clock.now().getTime();
    if (seen !== null && Date.parse(seen) > now) return { kind: "not_due", due_at: seen };
    const taken = await this.p.lease.acquire();
    if (!taken.ok) return { kind: "busy", holder: taken.holder };
    try {
      const cycle_id = `coordinator-${(seen ?? iso(now)).replace(/[-:]|\.\d+/g, "")}`;
      if (!(await this.p.store.claim(seen, iso(now + CYCLE_MS), cycle_id, iso(now)))) return { kind: "busy", holder: null };
      return { kind: "ran", cycle_id, actions: await this.cycle(cycle_id, settings) };
    } finally {
      await this.p.lease.release();
    }
  }

  private async cycle(cycle_id: string, settings: { max_tier: number; daily_usd: number }): Promise<CoordinatorAction[]> {
    const items = await this.ports.waiting();
    const out: CoordinatorAction[] = [];
    const record = async (a: Omit<CoordinatorAction, "cycle_id" | "seq" | "transcript_link">, transcript_link: string | null) => {
      const action = { ...a, cycle_id, seq: out.length + 1, transcript_link };
      await this.p.store.record(action, this.p.clock.now().toISOString());
      out.push(action);
    };
    const skipCycle = (reason: string) => record({ work_item_id: null, command: CYCLE, outcome: "skipped", reason }, null);
    // The gates: nothing waiting, or the UTC day's limit reached, calls no agent (the due time has moved already).
    if (items.length === 0) {
      await skipCycle(NOTHING_TO_DO);
      return out;
    }
    const day = utcDay(this.p.clock.now().getTime());
    const today = await this.p.store.spendOn(day);
    if (today.cost_usd >= settings.daily_usd) {
      // One question per UTC day: only the day's first stop asks, so an answered question is not asked again that day.
      // It is raised before the stop is stored, so a failure between the two asks again on the next stop (the store
      // dedupes the day's key, so a second raise adds nothing).
      if ((await this.p.store.limitStopsOn(day, LIMIT_REACHED)) === 0) {
        await this.ports.limitReached(coordinatorLimitAlert({ day, limit_usd: settings.daily_usd, spent_usd: today.cost_usd, unknown: today.unknown }));
      }
      await skipCycle(limitReason(day, settings.daily_usd, today));
      this.p.log.warn("the coordinator reached its daily limit", { cycle_id, day, limit_usd: settings.daily_usd });
      return out;
    }
    let answer: AgentCycle;
    try {
      answer = await this.p.agent({ cycle_id, items });
    } catch (err) {
      answer = { status: "failed", actions: [], transcript_link: null, cost_usd: null, tokens: 0, error: errorText(err) };
    }
    await this.spent(cycle_id, day, answer, settings.daily_usd);
    if (answer.status !== "completed") {
      await record({ work_item_id: null, command: CYCLE, outcome: "failed", reason: `the coordinator agent ended ${answer.status}${answer.error ? `: ${answer.error}` : ""}` }, answer.transcript_link);
      this.p.log.info("coordinator cycle done", { cycle_id, actions: out.length });
      return out;
    }
    // The lease may have run out while the agent worked: a cycle that lost it carries out nothing more.
    const kept = await this.p.lease.renew();
    for (const a of answer.actions) {
      const item = items.find((it) => it.id === a.work_item_id);
      const id = (a.work_item_id ?? null) as WorkItemId | null;
      const outcome = async (o: ActionOutcome, why: string) => record({ work_item_id: id, command: a.command, outcome: o, reason: why }, answer.transcript_link);
      if (a.command === SKIP) await outcome("skipped", a.reason);
      else if (a.command !== MERGE) await outcome("refused", `the coordinator carries out only ${MERGE} and ${SKIP}; ${a.reason}`);
      else if (!kept.ok) await outcome("skipped", `the coordinator lease was lost during the cycle; ${a.reason}`);
      else {
        const refusal = mergeRefusal(item, settings.max_tier);
        if (refusal !== null) await outcome("refused", refusal);
        else {
          let r: string | null, failed = false;
          try {
            r = await this.ports.merge(item!.id, `${cycle_id}:${item!.id}`);
          } catch (err) {
            [r, failed] = [`the merge failed: ${errorText(err)}`, true];
          }
          await outcome(r === null ? "requested" : failed ? "failed" : "refused", r ?? a.reason);
        }
      }
    }
    this.p.log.info("coordinator cycle done", { cycle_id, actions: out.length });
    return out;
  }

  /** The cycle's one spend row (kind `coordinator`, keyed on the cycle) and its Activity record, whose reason gives the cost. */
  private async spent(cycle_id: string, day: string, answer: Pick<AgentCycle, "status" | "cost_usd" | "tokens">, limit_usd: number): Promise<void> {
    const now = this.p.clock.now().toISOString();
    if (!(await this.p.store.recordSpend({ cycle_id, day, cost_usd: answer.cost_usd, tokens: answer.tokens }, now))) return;
    const today = await this.p.store.spendOn(day);
    await this.p.store.recordActivity({ subject: cycle_id, outcome: answer.status, reason: costReason(answer.cost_usd, day, limit_usd, today) }, now);
  }
}

/** A cycle's Activity reason: its cost (or that the runner reported none) and today's coordinator spend against the limit. */
export function costReason(cost_usd: number | null, day: string, limit_usd: number, today: DaySpend): string {
  const cost = cost_usd === null ? "the agent call reported no cost" : `the agent call cost ${usd(cost_usd)}`;
  return `${cost}; ${usd(today.cost_usd)} of the ${usd(limit_usd)} coordinator daily limit spent (UTC day ${day})${uncountedCycles(today.unknown)}`;
}

/** How the skipped record's reason at the daily limit starts (limitStopsOn counts them). */
const LIMIT_REACHED = "the coordinator daily limit is reached";

/** The skipped record's reason at the daily limit: the limit, today's spend, and how cycles resume. */
function limitReason(day: string, limit_usd: number, today: DaySpend): string {
  return `${LIMIT_REACHED}: ${usd(today.cost_usd)} spent of ${COORDINATOR_LIMIT_KEY} ${usd(limit_usd)} (UTC day ${day})${uncountedCycles(today.unknown)}; `
    + "no agent call until the owner raises the limit (approve <usd>) or the UTC day ends";
}
