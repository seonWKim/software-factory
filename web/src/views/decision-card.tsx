import { type MouseEvent, type ReactNode, type RefObject, useId, useRef, useState } from "react";
import { API, type CommandReply, type ItemCommand, type ItemDetail, type ThreadEntry, mergeReturned, showsMerge, useApi } from "../api.js";
import { Clamp } from "../components/ui/clamp.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { CARD_PAD, CARD_TITLE, SUB_TITLE } from "../components/ui/card.js";
import { Dialog } from "../components/ui/dialog.js";
import { Disclosure } from "../components/ui/disclosure.js";
import { Field } from "../components/ui/field.js";
import { ValueBlock } from "../components/ui/key-value.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import { OverflowMenu } from "../components/ui/menu.js";
import { DECISION_CARD } from "../components/ui/parts.js";
import { Textarea } from "../components/ui/textarea.js";
import { type DecisionAdvice, changesNothing, lastFailedRun } from "../../../src/shared/item-decision.js";
import { type MessageKey, en } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { Link } from "../nav.js";
import { PAGE_COMMANDS_PATH } from "../pages.js";
import { OutcomeText, PendingProposals, SENTENCE } from "./command-box.js";
import { PersonName, closePlanWords } from "./common.js";
import {
  AllowResolveDialog, CommandDialog, DIALOGS, type FormName, ItemCommands, MENU, allowsResolve, menuEntry, type OneTapChoice, QueuedFeedbackList,
  oneTapNote, pathsOf, pendingFeedback, primaryLabel, primaryOf, withPaths,
} from "./item-commands.js";
import { commandOutcome, lastPressed, notAllowed, useCommandSend } from "./command-send.js";
import { MergeButton } from "./merge-button.js";
import { ApproveDialog, type CommandDialogProps, type DecisionChoice, DecisionsPanel, InShort, approvePhase, chosenAnswers, commandLabel, initialChoices } from "./item-decisions.js";
import { AddContextActions, ContextDialog } from "./item-attachments.js";
import { ModelCredentialDialog } from "./model-credential-dialog.js";
import { summaryOf, threadOrder } from "./thread.js";

// The item page's DecisionCard (design 09-dashboard-item-commands): shown first on the page, and only while the item
// waits for the owner (why.next_actor is human). It reads top to bottom as what happened and what to do (one sentence
// each, from the item API's `decision`: src/shared/item-decision.ts), what the decision needs on screen (a plan's In
// short, the files an ask names, the feedback queued for the implementer), the raw failure and the newest factory
// message folded under Details, the plan's choices, then the one row of buttons, and under it the note box with the
// verdict's Good, Bad and Feedback. A state with no advice keeps its why sentence and shows the newest factory message.
// The one filled button is the decision's main action (Merge, Approve, Retry, "Allow these files" or Revise), so it
// never goes against the advice; the other commands follow in the API's order, then the "…" menu with Verdict and
// Reject (their dialogs). While a plan waits for approval Reject is the row's last button instead. The row stays at the window's lower edge while the card is taller than the window.
// Revise opens the five-section form only for an item with a spec; an advised Revise asks what should change and sends
// `revise`, or `retry` with the words as its notes where the item takes no `revise` (a recurring failure's hold). On a
// New item Add context and Attach take Revise's place. Every button and menu item carries `data-action`, its CLI
// command's name, and `data-item`, the item's ID (Good, Bad and Feedback are `verdict`, and the notes' Revise `retry`,
// with `data-choice`), and sends that command through the item commands route; one the API marks not allowed is
// disabled with the controller's reason under the row (in the menu, in its label). The command help (every command,
// how to type it) is behind ? and ⌘K, never in the card.

/** A catalog key built from a code, when the catalog has it. */
const known = (key: string): MessageKey | null => (key in en ? (key as MessageKey) : null);

/** Each advice in two sentences: what happened, then what to do; close_plan has its own (closePlanWords). */
const ADVICE: Readonly<Record<Exclude<DecisionAdvice, "close_plan">, readonly [what: MessageKey, todo: MessageKey]>> = {
  merge: ["decide.merge.what", "decide.merge.do"],
  approve_plan: ["decide.approve_plan.what", "decide.approve_plan.do"],
  start_run: ["decide.start_run.what", "decide.start_run.do"],
  allow_files: ["decide.allow_files.what", "decide.allow_files.do"],
  retry: ["decide.retry.what", "decide.retry.do"],
  retry_tests: ["decide.retry_tests.what", "decide.retry_tests.do"],
  revise: ["decide.revise.what", "decide.revise.do"],
};

/**
 * The two sentences of an item's decision: what happened (a failure in its own plain words when it has them), then what
 * to do; null for a state with no advice. Codes and raw error text are never in them.
 */
function decisionWords(d: ItemDetail["decision"], commands: readonly ItemCommand[]): { what: string; todo: string } | null {
  if (!d?.advice) return null;
  if (d.advice === "close_plan") return closePlanWords(commands);
  const [what, todo] = ADVICE[d.advice];
  return { what: t(known(`failure.${d.failure}.meaning`) ?? what), todo: t(todo) };
}

/** The newest factory message's anchor, shown in the thread (which opens to it). */
function showInThread(e: MouseEvent<HTMLAnchorElement>, anchor: string) {
  const el = document.getElementById(anchor);
  if (!el) return;
  e.preventDefault();
  history.replaceState(history.state, "", `#${anchor}`);
  // The thread listens for it and shows its earlier messages when the anchor is one of them (thread.tsx).
  dispatchEvent(new HashChangeEvent("hashchange"));
  setTimeout(() => el.scrollIntoView?.({ block: "start" }), 0);
}

/** The why reason code while the model_credential claim pause holds: the item waits for the owner to add a credential. */
const CREDENTIAL_PAUSE = "paused_model_credential";

/** A reply to a refused command (marker `factory:refused:`): it answers the command, so it is no evidence for a wait. */
const isRefusal = (m: ThreadEntry) => m.kind === "refused" || m.body.includes(" was not applied");

/** The newest factory message that is not a command refusal: the thread's evidence for the wait. */
function latestEvidence(thread: readonly ThreadEntry[] | undefined): ThreadEntry | undefined {
  return threadOrder(thread ?? []).find((m) => m.role === "factory" && !isRefusal(m));
}

/** The newest factory message of the thread, as evidence: its one-line summary and its anchor. */
function ThreadContext({ latest }: { latest: ThreadEntry }) {
  return (
    <div data-decide-context className="text-sm text-pretty text-text-1">
      <Clamp className="break-words">{summaryOf(latest.body)}</Clamp>
      <a href={`#${latest.anchor}`} onClick={(e) => showInThread(e, latest.anchor)} className={LINK_CLASS}>
        {t("decide.showInThread")}
      </a>
    </div>
  );
}

/** The newest plan in the thread, which the card's "Read the full plan" goes to. */
const latestPlan = (thread: readonly ThreadEntry[] | undefined): ThreadEntry | undefined => threadOrder(thread ?? []).find((m) => m.role === "factory" && m.kind === "spec");

/** The last failed run's error as stored: its code and its message, for Details. */
function rawFailure(runs: ItemDetail["runs"]): string | null {
  const error = lastFailedRun(runs)?.error;
  return error ? [error.code, error.detail].filter(Boolean).join(": ") : null;
}

/** The paths a permission ask names, which its button allows. */
function AskedPaths({ paths }: { paths: readonly string[] }) {
  if (paths.length === 0) return null;
  return (
    <div data-asked-paths className="text-sm text-text-1">
      <h3 className={SUB_TITLE}>{t("decide.askedPaths")}</h3>
      <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
        {paths.map((p) => <li key={p}><code className="font-mono text-xs break-all">{p}</code></li>)}
      </ul>
    </div>
  );
}

/**
 * An advised Revise: what should change, in the owner's words. `consequence` says what they start: a new plan
 * (`revise`), or another try with them as notes (`retry`, where the item takes no `revise`).
 */
function ReviseNotesDialog({ title, consequence, note: initial, busy, error, returnFocusTo, onSend, onClose }: CommandDialogProps & { consequence: string; note: string }) {
  const [note, setNote] = useState(initial);
  const uid = useId();
  return (
    <Dialog title={title} consequence={consequence} confirmLabel={t("decisions.sendRevise")} confirmDisabled={busy || note.trim() === ""}
      error={error} returnFocusTo={returnFocusTo} onConfirm={() => onSend(note.trim())} onClose={onClose}>
      <Field label={t("decide.notesLabel")} htmlFor={`${uid}-note`}>
        <Textarea id={`${uid}-note`} rows={4} value={note} onChange={(e) => setNote(e.target.value)} className="w-full" />
      </Field>
    </Dialog>
  );
}

interface DecisionCardProps {
  id: string;
  commands: readonly ItemCommand[];
  replies: readonly CommandReply[];
  /** The item's why sentence: the question of a state with no advice of its own. */
  question?: ReactNode;
}

/** The item's decision while the owner is next: what happened, what to do, then one button per action it takes. */
export function DecisionCard({ id, commands, replies, question = null }: DecisionCardProps) {
  const { session, on: enabled, busy, local, send: post } = useCommandSend(id);
  const [note, setNote] = useState("");
  const [open, setOpen] = useState<FormName | "approve" | "resolve" | "notes" | null>(null);
  const [credentialOpen, setCredentialOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const [picked, setPicked] = useState<DecisionChoice[] | null>(null);
  // The page's own item query (same key and options), read here for its `merge`, its thread and its waiting spec.
  const data = useApi<ItemDetail>(API.item(id)).data;
  const detail = data?.item;
  const merge = detail?.merge;
  const showMerge = showsMerge(merge);
  const phase = approvePhase(detail?.blocked_reason);
  // Only a spec at the gate is answered; the floor block, the Rule of Two and a held run approve no decisions.
  const atGate = phase === "spec_pending" || phase === "max_revisions";
  // A plan that changes nothing here takes no approval, so its choices have nothing to go with.
  const decisions = atGate && !changesNothing(commands) ? (data?.spec?.decisions ?? []) : [];
  const choices = picked ?? initialChoices(decisions);
  const answers = chosenAnswers(decisions, choices);
  const off = session.isError || session.data?.commands_enabled === false;
  const itemTitle = detail?.title ?? id;
  // The credential pause has no spec or run to judge: its one primary action is adding the credential (Good, Bad, Feedback hide).
  const credentialPause = detail?.why?.reason_code === CREDENTIAL_PAUSE;
  const decision = data?.decision;
  const words = decisionWords(decision, commands);
  // Where the item takes no `revise`, the advised Revise sends its words as a retry's notes (decision 2026-12-12).
  const notes = decision?.advice === "revise" && decision.main_action === null ? commands.find((c) => c.name === "retry" && c.allowed) : undefined;
  const primary = showMerge || credentialPause || notes ? undefined : decision ? commands.find((c) => c.name === decision.main_action && c.allowed) : primaryOf(commands);
  const asked = commands.map(pathsOf).find((p) => p.length > 0) ?? [];
  const latest = latestEvidence(data?.thread);
  const plan = decision?.advice === "approve_plan" || decision?.advice === "close_plan" || decision?.advice === "start_run" ? latestPlan(data?.thread) : undefined;
  // With an advice the thread's message only backs it: it folds under Details, unless the card links the plan itself.
  const folded = words && latest?.anchor !== plan?.anchor ? latest : undefined;
  const raw = words && decision?.failure ? rawFailure(data?.runs ?? []) : null;
  const alarms = words ? (detail?.why?.alarms ?? []) : [];
  const hasEvidence = (!words && !!latest) || !!plan || !!data?.spec?.in_short || asked.length > 0 || pendingFeedback(data?.timeline ?? []).length > 0;

  /** Sends `command` with `text`; once sent, empties the note box (`fromBox`: the text is the box's) or closes the dialog. */
  const send = async (command: string, text: string, fromBox: boolean) => {
    if (!(await post(command, text))) return;
    if (fromBox) setNote("");
    else setOpen(null);
    setPicked(null);
  };
  const verdict = commands.find((c) => c.name === "verdict");
  const resolve = commands.find(allowsResolve);
  const verdictOff = !enabled || busy || !verdict?.allowed;
  const tap = (choice: OneTapChoice) => {
    const text = oneTapNote(choice, note);
    if (text !== null && !verdictOff) void post("verdict", text).then((ok) => ok && setNote(""));
  };
  const feedback = oneTapNote("feedback", note);
  // A New item has no spec to comment on: Add context and Attach (AddContextActions) take Revise's place.
  const revise = commands.find((c) => c.name === "revise");
  const addContext = detail?.stage === "NEW" ? revise : undefined;
  // Reject is a button while a plan waits for approval (it answers the question, as Approve does) and as the main action; else in the menu.
  const inMenu = (c: ItemCommand) => MENU.includes(c.name) && c !== primary && !(c.name === "reject" && atGate);
  const shown = commands.filter((c) => c !== primary && c !== addContext && !inMenu(c));
  const rest = [...shown.filter((c) => c.name !== "reject"), ...shown.filter((c) => c.name === "reject")];
  // Verdict, and Reject in any other state: in the "…" menu, one the viewer may not send disabled with its reason.
  const menuItems = commands.filter(inMenu).map((c) => menuEntry(id, c, !enabled || busy, () => setOpen(c.name as FormName)));
  const actions = useRef<HTMLDivElement>(null);
  // The OverflowMenu owns its button, so a menu dialog hands focus back to it by looking it up when it closes.
  const moreButton = { get current() { return actions.current?.querySelector<HTMLElement>("[aria-haspopup=menu]") ?? null; } } as RefObject<HTMLElement | null>;
  // The last press's outcome only: the lines name no command, so an older refusal above a newer "sent" read as one answer.
  const pressed = lastPressed([...commands.map((c) => c.name), SENTENCE], replies, local);
  const outcomes = [
    ...commands.map((c) => ({ name: c.name, outcome: c.allowed ? commandOutcome(replies, c.name, local[c.name]) : notAllowed(c) })),
    { name: SENTENCE, outcome: commandOutcome(replies, SENTENCE, local[SENTENCE]) },
  ].filter((o) => o.outcome !== null && (o.name === pressed || commands.some((c) => c.name === o.name && !c.allowed)));

  const button = (c: ItemCommand) => {
    // Allow and resolve (an out_of_scope resolve failure's reply files) lists the files in AllowResolveDialog first.
    const advisedRevise = c === primary && c.name === "revise" && decision?.advice === "revise";
    const opensDialog = DIALOGS.includes(c.name) || (c.name === "approve" && phase !== null) || allowsResolve(c);
    // Applied at once (its label shows): not sent again before the item's new state arrives.
    const sent = local[c.name];
    const outcome = c.allowed ? commandOutcome(replies, c.name, sent) : notAllowed(c);
    const disabled = !enabled || busy || !c.allowed || (!!sent && "label" in sent && !!sent.label && outcome?.text === sent.label);
    return (
      <span key={c.name} className="inline-flex">
        <Button
          variant={c === primary ? "primary" : c.name === "reject" ? "danger" : "secondary"}
          data-action={c.name}
          data-item={id}
          disabled={disabled}
          title={c.description}
          {...(opensDialog ? { "aria-haspopup": "dialog" as const } : {})}
          onClick={(e) => {
            opener.current = e.currentTarget;
            if (!opensDialog) void send(c.name, withPaths(c, note), true);
            else setOpen(advisedRevise ? "notes" : (c.name as FormName | "approve" | "resolve"));
          }}
        >
          {pathsOf(c).length === 0 ? commandLabel(c.name) : allowsResolve(c) ? primaryLabel(c) : t("decide.allowFiles")}
        </Button>
      </span>
    );
  };

  return (
    <section aria-label={t("decide.title")} data-decide data-decision-card className={cn("flex flex-col gap-4", DECISION_CARD, CARD_PAD)}>
      <div data-decision-question>
        <h2 className={cn("mb-2", CARD_TITLE)}>{t("decide.title")}</h2>
        {words ? (
          <div data-testid="why" data-advice={decision!.advice} className="max-w-[75ch] space-y-1 text-sm text-pretty">
            <p data-decision-what className="text-text-1">{words.what}</p>
            <p data-decision-todo className="text-text-2">{words.todo}</p>
          </div>
        ) : question}
      </div>
      {hasEvidence && (
        <div data-decision-evidence className="space-y-2">
          {!words && latest && (
            <>
              <h3 className={SUB_TITLE}>{t("decide.evidence")}</h3>
              <ThreadContext latest={latest} />
            </>
          )}
          <InShort spec={data?.spec} />
          {plan && <a href={`#${plan.anchor}`} onClick={(e) => showInThread(e, plan.anchor)} className={cn("inline-block text-sm", LINK_CLASS)}>{t("decide.fullPlan")}</a>}
          <AskedPaths paths={asked} />
          <QueuedFeedbackList timeline={data?.timeline} />
        </div>
      )}
      {(raw || folded || alarms.length > 0) && (
        <Disclosure data-decision-details summary={t(alarms.length > 0 ? "decide.detailsAlarm" : "decide.details")}>
          <div data-raw className="max-w-[75ch] space-y-2">
            {raw && <ValueBlock>{raw}</ValueBlock>}
            {alarms.map((a) => <p key={a} className="text-sm text-pretty wrap-anywhere text-text-1">{a}</p>)}
            {folded && <ThreadContext latest={folded} />}
          </div>
        </Disclosure>
      )}
      {/* No box of its own, so the sticky button row is held by the card and stays in view from a long plan's first line. */}
      <section aria-label={t("commands.label")} className="contents">
        {off && (
          <p role="status" data-commands-off className="text-sm text-pretty text-text-2">
            {t("commands.offBefore")}
            <Link href={PAGE_COMMANDS_PATH} className={LINK_CLASS}>
              {t("commands.offSettings")}
            </Link>
            {t("commands.offAfter")}
          </p>
        )}
        <DecisionsPanel decisions={decisions} choices={choices} onChange={(i, c) => setPicked(choices.map((x, j) => (j === i ? c : x)))} />
        <div ref={actions} data-decision-actions className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 bg-surface py-2">
          {credentialPause && (
            <Button variant="primary" data-action="add_model_credential" aria-haspopup="dialog" onClick={() => setCredentialOpen(true)}>
              {t("needs.addCredential")}
            </Button>
          )}
          {showMerge ? <span className="inline-flex"><MergeButton id={id} source={detail?.source.type} merge={merge} replies={replies} returned={mergeReturned(data)} /></span> : primary && button(primary)}
          {notes && (
            <span className="inline-flex">
              <Button variant="primary" data-action="retry" data-item={id} data-choice="notes" disabled={!enabled || busy} aria-haspopup="dialog"
                onClick={(e) => { opener.current = e.currentTarget; setOpen("notes"); }}>
                {commandLabel("revise")}
              </Button>
            </span>
          )}
          {rest.map(button)}
          {addContext && (
            <AddContextActions id={id} title={itemTitle} token={session.data?.csrf_token} off={!enabled || busy || !addContext.allowed}
              error={local.revise && "error" in local.revise ? local.revise.error : null} send={(text) => post("revise", text)} />
          )}
          {menuItems.length > 0 && <OverflowMenu label={t("commands.more")} items={menuItems} />}
        </div>
        <div className="flex flex-col items-start gap-1 empty:hidden">
          {outcomes.map((o) => <div key={o.name} data-outcome-of={o.name}><OutcomeText outcome={o.outcome} /></div>)}
        </div>
        <div data-decision-note className="max-w-xl space-y-2">
          <Textarea
            aria-label={t("commands.note")}
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              // Ctrl/⌘+Enter: the note is read as a sentence; the factory proposes the commands it names (below).
              if (!(e.ctrlKey || e.metaKey) || e.key !== "Enter") return;
              e.preventDefault();
              if (enabled && !busy && note.trim() !== "") void send(SENTENCE, note, true);
            }}
            placeholder={t("commands.notePlaceholder")}
            className="block w-full"
          />
          {verdict && !credentialPause && (
            <div className="flex flex-wrap items-center gap-2">
              <span data-verdict className="inline-flex">
                {/* Good and Bad send a verdict at once: actions, not a choice, so two Buttons in one named group. */}
                <ButtonRow role="group" aria-label={t("commands.verdict")}>
                  {([["good", t("commands.good")], ["bad", t("commands.bad")]] as const).map(([choice, label]) => (
                    <Button key={choice} size="sm" data-action="verdict" data-item={id} data-choice={choice} onClick={() => tap(choice)}>
                      {label}
                    </Button>
                  ))}
                </ButtonRow>
              </span>
              <Button
                size="sm"
                data-action="verdict"
                data-item={id}
                data-choice="feedback"
                disabled={verdictOff || feedback === null}
                title={`${verdict.description}${t("commands.needFeedback")}`}
                onClick={() => feedback !== null && tap("feedback")}
              >
                {t("commands.feedback")}
              </Button>
            </div>
          )}
          {enabled && session.data?.actor && (
            <p data-commands-actor className="text-xs text-pretty text-text-2">
              {t("commands.actingAs")}<PersonName id={session.data.actor} viewer={session.data.actor} />{t("commands.actorFrom", { source: session.data.actor_source === "config" ? t("commands.sourceConfig") : t("commands.sourceEnv") })}
            </p>
          )}
        </div>
        <PendingProposals proposals={data?.proposals ?? []} enabled={enabled} busy={busy} outcomes={(proposal) => commandOutcome([], proposal, local[proposal])} send={post} />
        {credentialOpen && <ModelCredentialDialog onClose={() => setCredentialOpen(false)} />}
        {open === "approve" && phase !== null && (
          <ApproveDialog
            title={`${commandLabel("approve")} ${itemTitle}`}
            phase={phase}
            answers={answers}
            note={note}
            busy={busy || !enabled}
            error={local.approve && "error" in local.approve ? local.approve.error : null}
            returnFocusTo={opener}
            onSend={(text) => void send("approve", text, false)}
            onClose={() => setOpen(null)}
          />
        )}
        {open === "revise" && !data?.spec && (
          <ContextDialog
            title={`${t("attach.addContext")} ${itemTitle}`}
            busy={busy || !enabled}
            error={local.revise && "error" in local.revise ? local.revise.error : null}
            returnFocusTo={opener}
            onSend={(text) => void send("revise", text, false)}
            onClose={() => setOpen(null)}
          />
        )}
        {open === "notes" && (
          <ReviseNotesDialog
            title={`${commandLabel("revise")} ${itemTitle}`}
            consequence={t(notes ? "decide.notesConsequence" : "decide.reviseConsequence")}
            note={note}
            busy={busy || !enabled}
            error={((l) => (l && "error" in l ? l.error : null))(local[notes ? "retry" : "revise"])}
            returnFocusTo={opener}
            onSend={(text) => void send(notes ? "retry" : "revise", text, false)}
            onClose={() => setOpen(null)}
          />
        )}
        {open === "resolve" && resolve && (
          <AllowResolveDialog
            title={`${t("needs.actAllowResolve")} ${itemTitle}`}
            paths={pathsOf(resolve)}
            note={note}
            busy={busy || !enabled}
            error={local.resolve && "error" in local.resolve ? local.resolve.error : null}
            returnFocusTo={opener}
            onSend={(text) => void send("resolve", withPaths(resolve, text), false)}
            onClose={() => setOpen(null)}
          />
        )}
        {open !== null && open !== "approve" && open !== "resolve" && open !== "notes" && !(open === "revise" && !data?.spec) && (
          <CommandDialog
            command={open}
            title={itemTitle}
            pr={detail?.change_ref ?? null}
            busy={busy || !enabled}
            error={local[open] && "error" in local[open] ? local[open].error : null}
            returnFocusTo={commands.some((c) => c.name === open && inMenu(c)) ? moreButton : opener}
            onSend={(text) => void send(open, text, false)}
            onClose={() => setOpen(null)}
          />
        )}
      </section>
    </section>
  );
}

/**
 * The item's decision on the item page and in a task's state dialog: the DecisionCard while the owner is next
 * (why.next_actor human), else its reason and its "…" menu (ItemCommands).
 */
export function ItemDecision({ id, commands, replies, reason = null }: { id: string; commands: readonly ItemCommand[]; replies: readonly CommandReply[]; reason?: ReactNode }) {
  const waiting = useApi<ItemDetail>(API.item(id)).data?.item.why?.next_actor === "human";
  return waiting ? <DecisionCard id={id} commands={commands} replies={replies} question={reason} /> : <ItemCommands id={id} commands={commands} reason={reason} />;
}
