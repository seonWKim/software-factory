import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { type ChatCommandInput, type ChatSendOutput, chatCommand, chatDecision, chatMode, itemsChanges } from "../api/generated.js";
import { type ItemCommand, plainRefusal, plainText } from "../api/item-commands.js";
import { type Why, showsMerge } from "../api/items.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { Clamp } from "../components/ui/clamp.js";
import { ROW_LINK_CLASS } from "../components/ui/link-style.js";
import { Markdown } from "../components/ui/markdown.js";
import { Notice } from "../components/ui/notice.js";
import { CHAT_BLOCK, CHAT_ITEM, INSET_ROW, FILL_2 } from "../components/ui/parts.js";
import { Tooltip } from "../components/ui/menu.js";
import { Textarea } from "../components/ui/textarea.js";
import { cn } from "../lib/cn.js";
import { type MessageKey } from "../i18n/en.js";
import { changesNothing } from "../../../src/shared/item-decision.js";
import { t } from "../i18n/index.js";
import { whyText } from "../lib/format.js";
import { Link } from "../nav.js";
import { BASE, itemPath } from "../pages.js";
import { type Outcome, OutcomeText } from "./command-box.js";
import { RawDetails } from "./display.js";
import { closePlanWords } from "./common.js";
import { AllowResolveDialog, CommandDialog, DIALOGS, type FormName, allowsResolve, pathsOf, primaryLabel, primaryOf, withPaths } from "./item-commands.js";
import { answerTo, awaitsReply, useReplies } from "./command-send.js";
import { commandLabel } from "./item-decisions.js";
import { summaryOf } from "./thread.js";

// A Needs-you decision in the chat (design 09-dashboard-chat, 04-chat-commands): the decision of the item the chat is
// opened on (?item=), read through chat.decision and sent through chat.command, the item commands route's own path
// (itemCommandSend), so a button here changes the item exactly as the item page's button and the typed command do.
// It reads top to bottom as the question (the why sentence, Markdown), the evidence (In short and the newest factory
// message, each in a Clamp), one row of buttons (the recommendation first, the one primary), a reply box whose words
// are sent as a sentence the controller reads into pending proposals, and those proposals with Confirm all and Cancel.
// What a press did stays on the card, also once the item no longer waits: a send the controller answers later is read
// until its answer (useReplies), so a refusal shows and nothing ends at "sent". No item or proposal ID is shown. The verdict's Good, Bad and Feedback stay on the item page.

/** The catalog key of a build stage's phrase; a stage not listed reads as "In progress", never as its code. */
function stagePhaseKey(stage: string): MessageKey {
  switch (stage) {
    case "NEW": return "chat.build.stage.NEW";
    case "READY": return "chat.build.stage.READY";
    case "RUNNING": return "chat.build.stage.RUNNING";
    case "REVIEW": return "chat.build.stage.REVIEW";
    case "CLOSED": return "chat.build.stage.CLOSED";
    default: return "chat.build.stage.other";
  }
}

/** The commands whose note is the reply box's words: the reason or the feedback (src/ui/commands.ts NEEDS_TEXT). */
const WITH_NOTE: readonly string[] = ["reject", "revise"];

/** The decision's query key: a send refetches it, so the buttons and proposals follow the item. */
const decisionKey = (item: string) => ["chat", "decision", item] as const;

/** The stored permission mode with the project and the Ask model's name (chat.mode), undefined until it has loaded; shared by the badge and the composer's footer. */
export function useChatMode() {
  return useQuery({ queryKey: ["chat", "mode"], queryFn: () => chatMode({}), staleTime: 30_000 }).data;
}

/** The stored permission mode in a Badge (decision 2: above the conversation), read through chat.mode. */
export function ModeBadge() {
  const mode = useChatMode()?.mode;
  if (mode === undefined) return null;
  const key = `chat.mode.${mode}`;
  return (
    <span data-chat-mode={mode} className="inline-flex min-w-0 items-center gap-2 text-xs text-text-2">
      <span>{t("chat.mode")}</span>
      <Tooltip text={t("chat.modeHint")}><Badge>{key in MODE_WORDS ? t(key as MessageKey) : mode}</Badge></Tooltip>
      <Link href={`${BASE}settings`} className={ROW_LINK_CLASS}>{t("chat.modeChange")}</Link>
    </span>
  );
}

/** The mode words en/chat.ts has; an unknown mode shows as stored. */
const MODE_WORDS: Readonly<Record<string, true>> = { "chat.mode.ask_all": true, "chat.mode.ask_irreversible": true, "chat.mode.full": true };

/**
 * What a send did, in the decision's words: a refusal (Notice) or the result line (OutcomeText). `asked` is the send's
 * seq while the controller has not answered it.
 */
export type SendResult = ({ refusal: string } | { outcome: Outcome }) & { asked?: number };

/** The result of one answer: refused (status or outcome), else applied, or sent for the controller. */
export function resultOf(res: { ok: boolean; status: number; value: { error?: string; outcome?: string; refusal?: string | null; refusal_code?: string | null } }): SendResult {
  if (!res.ok) return { refusal: res.status === 503 ? t("chat.decisionOff") : plainText(res.value.error ?? "") };
  if (res.value.outcome === "refused") return { refusal: plainRefusal(res.value.refusal_code, res.value.refusal) };
  return { outcome: { tone: "status", text: res.value.outcome === "applied" || res.value.outcome === "already_done" ? t("chat.decisionApplied") : t("commands.sent") } };
}

/** Sends one item command through chat.command: what it did, also when the send itself failed. */
async function sendCommand(token: string, input: ChatCommandInput): Promise<SendResult> {
  try {
    const res = await chatCommand(token, input);
    const { outcome, seq } = res.value;
    return { ...resultOf(res), ...(res.ok && (outcome === undefined || outcome === "queued") && { asked: seq }) };
  } catch {
    return { refusal: t("chat.decisionFailed") };
  }
}

/** Reads `item` until the controller has answered the send `result` (its `asked`), then gives `settle` how it ended: the refusal, or applied. */
function useLaterAnswer(item: string, result: SendResult | null | undefined, settle: (r: SendResult) => void) {
  const asked = result?.asked;
  const replies = useReplies(item, asked !== undefined);
  useEffect(() => {
    const answer = asked === undefined ? undefined : answerTo({ seq: asked }, replies);
    if (!answer || !result) return;
    // "sent" ends as Done; a Merge keeps "Merging…", since the controller merges after it took the command.
    const outcome = "outcome" in result && !awaitsReply(result.outcome) ? result.outcome : { tone: "status" as const, text: t("chat.decisionApplied") };
    settle(answer.refusal !== null ? { refusal: plainRefusal(answer.refusal_code, answer.refusal) } : { outcome });
  }, [asked, replies]);
}

/** What a send did, where it was pressed; nothing before one. */
function Said({ result }: { result: SendResult | null | undefined }) {
  if (!result) return null;
  return "refusal" in result ? <Notice tone="bad">{result.refusal}</Notice> : <div data-decision-result><OutcomeText outcome={result.outcome} /></div>;
}

/** The decision of `item` while the owner is next; nothing for any other item. */
export function ChatDecision({ item, token }: { item: string; token: string | undefined }) {
  const client = useQueryClient();
  const { data } = useQuery({ queryKey: decisionKey(item), queryFn: () => chatDecision({ item }), retry: false });
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SendResult | null>(null);
  /** Reject or Revise pressed with an empty reply box: its dialog asks for the words the command needs. */
  const [asking, setAsking] = useState<FormName | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const field = useId();
  useLaterAnswer(item, result, (r) => {
    setResult(r);
    void client.invalidateQueries({ queryKey: decisionKey(item) });
  });
  if (!data?.waiting) {
    return !data || !result ? null : (
      <section data-chat-decision aria-label={t("chat.decision")} className={cn(CHAT_BLOCK, "min-w-0 space-y-3 p-4")}>
        {data.title ? <p data-raw className="text-xs text-text-2 break-words">{data.title}</p> : null}
        <Said result={result} />
      </section>
    );
  }

  const send = async (input: Omit<ChatCommandInput, "item">, clear = false) => {
    if (token === undefined || busy) return;
    setBusy(true);
    const r = await sendCommand(token, { item, ...input });
    setResult(r);
    if (clear && "outcome" in r) setReply("");
    setBusy(false);
    await client.invalidateQueries({ queryKey: decisionKey(item) });
  };

  const ready = showsMerge(data.merge);
  const { primary, ordered } = buttonsOf(ready ? withBuildButtons(data.commands, data.merge) : data.commands);
  const blocked = ordered.find((c) => !c.allowed && c.reason);
  const text = reply.trim();
  return (
    <section data-chat-decision aria-label={t("chat.decision")} className={cn(CHAT_BLOCK, "min-w-0 space-y-3 p-4")}>
      {data.title ? <p data-raw className="text-xs text-text-2 break-words">{data.title}</p> : null}
      <div data-decision-question className="min-w-0 break-words">
        <Markdown text={questionOf(data)} />
      </div>
      {data.stage ? (
        <div className="space-y-1">
          <p data-build-state className="text-xs text-text-2">{ready ? t("chat.build.ready") : t("chat.build.state", { phase: t(stagePhaseKey(data.stage)) })}</p>
          <RawDetails><span data-raw>{data.stage}</span></RawDetails>
        </div>
      ) : null}
      <Evidence data={data} />
      {ready && data.has_changes ? <BuildChanges item={item} /> : null}
      {ordered.length > 0 ? (
        <ButtonRow data-decision-actions>
          {ordered.map((c) => (
            <Button
              key={c.name}
              variant={c === primary ? "primary" : "secondary"}
              data-action={c.name}
              {...(c === primary && { "data-recommended": "" })}
              disabled={!c.allowed || busy || token === undefined}
              onClick={(e) => {
                opener.current = e.currentTarget;
                if (!WITH_NOTE.includes(c.name)) void send({ command: c.name });
                else if (text === "") setAsking(c.name as FormName);
                else void send({ command: c.name, note: text }, true);
              }}
            >
              {ready && c.name === "revise" ? t("chat.build.change") : ready && c.name === "merge" ? t("chat.build.merge") : commandLabel(c.name)}
            </Button>
          ))}
        </ButtonRow>
      ) : null}
      {blocked ? <OutcomeText outcome={{ tone: "status", text: plainRefusal(blocked.reason_code ?? "not_allowed", blocked.reason) }} /> : null}
      <div className="space-y-2">
        <label htmlFor={field} className="text-xs text-text-2">{t("chat.decisionReply")}</label>
        <Textarea id={field} rows={2} value={reply} onChange={(e) => setReply(e.target.value)} className="w-full" />
        <ButtonRow>
          <Button data-action="sentence" disabled={text === "" || busy || token === undefined} onClick={() => void send({ command: "sentence", note: text }, true)}>
            {t("chat.decisionSendReply")}
          </Button>
        </ButtonRow>
      </div>
      {data.proposals.length > 0 ? (
        <ul aria-label={t("command.proposals")} className="space-y-2">
          {data.proposals.map((p, n) => (
            <li key={p.id} data-chat-proposal={n} className={cn(CHAT_ITEM, "min-w-0 p-2")}>
              <p className="text-xs text-text-1">{t("command.pending")}</p>
              <ul className="my-1 space-y-0.5">
                {p.lines.map((l) => <li key={l} className="min-w-0 text-sm break-words"><code className="break-all">{l}</code></li>)}
              </ul>
              <ButtonRow>
                <Button variant="ghost" data-action="proposal_cancel" disabled={busy || token === undefined} onClick={() => void send({ command: "proposal_cancel", proposal: p.id })}>{t("common.cancel")}</Button>
                <Button data-action="proposal_confirm" disabled={busy || token === undefined} onClick={() => void send({ command: "proposal_confirm", proposal: p.id })}>{t("command.confirmAll")}</Button>
              </ButtonRow>
            </li>
          ))}
        </ul>
      ) : null}
      <Said result={result} />
      {asking && (
        <CommandDialog command={asking} title={data.title ?? t("chat.untitledItem")} pr={null} busy={busy} error={null} returnFocusTo={opener}
          onSend={(note) => void send({ command: asking, note }).then(() => setAsking(null))} onClose={() => setAsking(null)} />
      )}
    </section>
  );
}

/** The commands of a build that is ready: Merge (disabled with its reason when the item does not take it) and Change something (revise) are always among them. */
function withBuildButtons(all: readonly Record<string, unknown>[], merge: { enabled: boolean; reason: string | null } | null): Record<string, unknown>[] {
  const has = (name: string) => all.some((c) => c.name === name);
  return [...all, ...(has("merge") ? [] : [{ name: "merge", allowed: false, reason: merge?.reason ?? null }]), ...(has("revise") ? [] : [{ name: "revise", allowed: true, reason: null }])];
}

type ChangedFile = { path: string; added: number | null; removed: number | null };

/** The build's changed files with their counts, and a file's diff once the owner opens it: read with items.changes, only while the build is ready and has a branch to show (this is mounted for such a build only). */
function BuildChanges({ item }: { item: string }) {
  const [picked, pick] = useState<string | null>(null);
  const list = useQuery({ queryKey: ["chat", "changes", item], queryFn: () => itemsChanges({ id: item }), retry: false });
  const diff = useQuery({ queryKey: ["chat", "changes", item, picked], queryFn: () => itemsChanges({ id: item, ...(picked && { path: picked }) }), enabled: picked !== null, retry: false });
  if (list.isError) return <Notice tone="bad">{t("chat.build.failed")}</Notice>;
  if (!list.data) return <p className="text-xs text-text-2">{t("chat.build.loading")}</p>;
  const files = (list.data.files ?? []) as ChangedFile[];
  const file = diff.data?.file as { diff: string; withheld: boolean; truncated: boolean } | undefined;
  return (
    <div data-build-changes className="min-w-0 space-y-2">
      {files.length === 0 ? <p className="text-xs text-text-2">{t("chat.build.none")}</p> : (
        <ul aria-label={t("chat.build.files")} className={`divide-y divide-border border border-border ${INSET_ROW}`}>
          {files.map((f) => (
            <li key={f.path} data-file={f.path} className="flex min-w-0 items-center justify-between gap-2 px-2 py-1 text-sm">
              <Button variant="ghost" aria-pressed={picked === f.path} className="min-w-0 break-all font-mono" onClick={() => pick(picked === f.path ? null : f.path)}>{f.path}</Button>
              {f.added === null || f.removed === null ? <span>{t("item.binary")}</span> : (
                <span className="tabular-nums"><span className="text-pill-ok-fg">+{f.added}</span> <span className="text-pill-bad-fg">−{f.removed}</span></span>
              )}
            </li>
          ))}
        </ul>
      )}
      {files.length > 0 && picked === null ? <p className="text-xs text-text-2">{t("chat.build.pick")}</p> : null}
      {picked !== null ? (
        diff.isError ? <Notice tone="bad">{t("chat.build.failed")}</Notice> : !file ? <p className="text-xs text-text-2">{t("chat.build.loading")}</p> : (
          <div className="space-y-1">
            <p className="text-xs text-text-2 break-all">{t("chat.build.diff", { path: picked })}</p>
            <pre data-diff className={`max-h-80 overflow-auto border border-border p-2 font-mono text-xs whitespace-pre ${INSET_ROW} ${FILL_2}`}>{file.diff}</pre>
            {file.truncated ? <p className="text-xs text-text-2">{t("item.truncated")}</p> : null}
          </div>
        )
      ) : null}
    </div>
  );
}

/** The question: the why sentence, or for a plan that changes nothing here what the item page says of it. */
function questionOf({ why, commands }: { why: Record<string, unknown>; commands: readonly Record<string, unknown>[] }): string {
  const taken = commands as unknown as ItemCommand[];
  return changesNothing(taken) ? Object.values(closePlanWords(taken)).join(" ") : whyText(why as unknown as Why);
}

/** The evidence: In short (one clamped paragraph, its bold and code marks left out), then the newest factory message's summary, each clamped. */
function Evidence({ data }: { data: { in_short: string | null; evidence: string | null } }) {
  if (!data.in_short && !data.evidence) return null;
  return (
    <div data-decision-evidence className="min-w-0 space-y-1 text-sm text-pretty text-text-1">
      {data.in_short ? <Clamp className="break-words">{data.in_short.replace(/\*\*|`/g, "")}</Clamp> : null}
      {data.evidence ? <Clamp className="break-words">{summaryOf(data.evidence)}</Clamp> : null}
    </div>
  );
}

/** A reply's item rows: the cards and the one bulk card chat.send answers (design 09-dashboard-chat-replies). */
export type ReplyItems = NonNullable<ChatSendOutput["items"]>;

/** The command buttons in order: Merge first when the owner may merge, else the recommendation (primaryOf); Reject last; the verdict stays on the item page. */
function buttonsOf(all: readonly Record<string, unknown>[]): { primary: ItemCommand | undefined; ordered: ItemCommand[] } {
  const commands = (all as unknown as ItemCommand[]).filter((c) => c.name !== "verdict");
  const primary = commands.find((c) => c.name === "merge" && c.allowed) ?? primaryOf(commands);
  const rank = (c: ItemCommand) => (c === primary ? 0 : c.name === "reject" ? 2 : 1);
  return { primary, ordered: [...commands].sort((a, b) => rank(a) - rank(b)) };
}

/** What a card tells the page: an item and what its command did, now or once the controller answered it. */
type OnSent = (item: string, result: SendResult) => void;
type Sent = Readonly<Record<string, SendResult>>;

/** Whether a command was sent for the item and not refused: its buttons then give way to the result line. */
const isSent = (r: SendResult | undefined): boolean => r !== undefined && "outcome" in r;

/**
 * Sends an item command for each of `items` in turn through chat.command, the item commands route's own path. Each item
 * has its own answer (`onSent`): a refusal shows on its row and the next item is still sent. Gives the last one's answer.
 */
function useItemSend(token: string | undefined, onSent: OnSent) {
  const [busy, setBusy] = useState(false);
  const send = async (items: readonly string[], command: string, note = ""): Promise<SendResult | null> => {
    if (token === undefined || busy) return null;
    setBusy(true);
    let last: SendResult | null = null;
    for (const item of items) {
      const r = await sendCommand(token, { item, command, ...(note !== "" && { note }) });
      last = command === "merge" && "outcome" in r ? { ...r, outcome: { tone: "status", text: t("commands.merging") } } : r;
      onSent(item, last);
    }
    setBusy(false);
    return last;
  };
  return { busy, send };
}

/** The item's title, a link to its page. */
function ItemTitle({ id, title }: { id: string; title: string | null }) {
  return <p className="min-w-0 text-sm font-medium"><Link href={itemPath(id)} data-raw className={`${ROW_LINK_CLASS} break-words`}>{title ?? t("chat.untitledItem")}</Link></p>;
}

/** One item's card: title, why, evidence and one button per command it takes; Reject, Revise and Allow and resolve ask for their words first. */
function ItemCard({ card, token, sent, onSent }: { card: ReplyItems["cards"][number]; token: string | undefined; sent: SendResult | undefined; onSent: OnSent }) {
  const { busy, send } = useItemSend(token, onSent);
  useLaterAnswer(card.id, sent, (r) => onSent(card.id, r));
  /** The open dialog's command, and the refusal of its own send. */
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ItemCommand | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const { primary, ordered } = buttonsOf(card.commands);
  const title = card.title ?? t("chat.untitledItem");
  const asks = (c: ItemCommand) => DIALOGS.includes(c.name) || allowsResolve(c);
  const dialog = open && {
    busy, error, returnFocusTo: opener, onClose: () => setOpen(null),
    onSend: (text: string) => void send([card.id], open.name, withPaths(open, text)).then((r) => (r && "refusal" in r ? setError(r.refusal) : setOpen(null))),
  };
  return (
    <section data-chat-item-card data-item={card.id} aria-label={title} className={cn(CHAT_BLOCK, "min-w-0 space-y-3 p-4")}>
      <ItemTitle id={card.id} title={card.title} />
      <div data-decision-question className="min-w-0 break-words"><Markdown text={questionOf(card)} /></div>
      {/* With In short, the newest message is the plan itself, whose summary is only its heading. */}
      <Evidence data={{ in_short: card.in_short, evidence: card.in_short ? null : card.evidence }} />
      {isSent(sent) ? null : (
        <ButtonRow data-decision-actions>
          {ordered.map((c) => (
            <Button
              key={c.name}
              variant={c === primary ? "primary" : "secondary"}
              data-action={c.name}
              disabled={!c.allowed || busy || token === undefined}
              {...(asks(c) && { "aria-haspopup": "dialog" as const })}
              onClick={(e) => {
                opener.current = e.currentTarget;
                if (asks(c)) {
                  setError(null);
                  setOpen(c);
                } else void send([card.id], c.name, withPaths(c, ""));
              }}
            >
              {pathsOf(c).length > 0 ? primaryLabel(c) : commandLabel(c.name)}
            </Button>
          ))}
        </ButtonRow>
      )}
      {open === null ? <Said result={sent} /> : null}
      {open && dialog && (allowsResolve(open)
        ? <AllowResolveDialog title={`${t("needs.actAllowResolve")} ${title}`} paths={pathsOf(open)} {...dialog} />
        : <CommandDialog command={open.name as FormName} title={title} pr={null} {...dialog} />)}
    </section>
  );
}

/** One item of the bulk card: its title, then why, or what its command did. */
function BulkRow({ row, sent, onSent }: { row: NonNullable<ReplyItems["bulk"]>["rows"][number]; sent: SendResult | undefined; onSent: OnSent }) {
  useLaterAnswer(row.id, sent, (r) => onSent(row.id, r));
  return (
    <li data-bulk-row={row.id} className="min-w-0 space-y-1 py-3 first:pt-0">
      <ItemTitle id={row.id} title={row.title} />
      <Said result={sent} />
    </li>
  );
}

/** The bulk card: one row per item and one "Merge N" button for the rows not sent yet; each row keeps its own answer. */
function BulkCard({ bulk, token, sent, onSent }: { bulk: NonNullable<ReplyItems["bulk"]>; token: string | undefined; sent: Sent; onSent: OnSent }) {
  const { busy, send } = useItemSend(token, onSent);
  const left = bulk.rows.filter((r) => !isSent(sent[r.id])).map((r) => r.id);
  return (
    <section data-chat-bulk-card aria-label={t("chat.bulkCard")} className={cn(CHAT_BLOCK, "min-w-0 space-y-3 p-4")}>
      {left.length > 0 && bulk.rows[0] ? <Markdown text={whyText(bulk.rows[0].why as unknown as Why)} /> : null}
      <ul className="divide-y divide-border">
        {bulk.rows.map((r) => (
          <BulkRow key={r.id} row={r} sent={sent[r.id]} onSent={onSent} />
        ))}
      </ul>
      {left.length > 0 ? (
        <ButtonRow data-decision-actions>
          <Button variant="primary" data-action={bulk.command} disabled={busy || token === undefined} onClick={() => void send(left, bulk.command)}>
            {t("chat.bulkAction", { command: commandLabel(bulk.command), count: String(left.length) })}
          </Button>
        </ButtonRow>
      ) : null}
    </section>
  );
}

/** The item cards under a reply that names items, the bulk card first: built by the server from store rows; showing them sends nothing. `sent`: what each item's command did. */
export function ChatItemCards({ items, token, sent = {}, onSent }: { items: ReplyItems; token: string | undefined; sent?: Sent | undefined; onSent: OnSent }) {
  return (
    <div data-chat-items className="mt-3 space-y-3">
      {items.bulk ? <BulkCard bulk={items.bulk} token={token} sent={sent} onSent={onSent} /> : null}
      {items.cards.map((c) => <ItemCard key={c.id} card={c} token={token} sent={sent[c.id]} onSent={onSent} />)}
    </div>
  );
}
