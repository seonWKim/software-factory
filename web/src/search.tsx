import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { API, type ItemDetail, type ItemRow, type Items, type PausesView, type Session, plainRefusal, plainText, postResume, postTaskAdd, useApi } from "./api.js";
import { commandsList } from "./api/generated.js";
import { Button } from "./components/ui/button.js";
import { SUB_TITLE } from "./components/ui/card.js";
import { CutText } from "./components/ui/clamp.js";
import { Input } from "./components/ui/input.js";
import { Tooltip } from "./components/ui/menu.js";
import { useWide } from "./components/ui/parts.js";
import { cn } from "./lib/cn.js";
import { Kbd } from "./components/ui/notice.js";
import { SHORTCUTS, SHORTCUT_GROUPS, type Shortcut, type ShortcutGroup } from "./keys.js";
import { t } from "./i18n/index.js";
import { type MessageKey } from "./i18n/en.js";
import { BASE, PAGES, itemPath } from "./pages.js";
import { ModalPanel, announceStatus } from "./components/ui/dialog.js";
import { useCommandSend } from "./views/command-send.js";
import { withPaths } from "./views/item-commands.js";
import { OWNER_PAUSE, StopAgentsDialog } from "./views/system-banner.js";
import { ALERT, idFor } from "./views/tasks/shared.js";
import { ApproveDialog, approvePhase, chosenAnswers, commandLabel, initialChoices } from "./views/item-decisions.js";

// Search or run (design 09-dashboard-search), the top bar's control and ⌘K: the pages, the items the page has already
// loaded (the cached /api/v1/items reads), the closed items of the existing closed=1 read, and four commands. No search
// endpoint.
//
// A command is offered when GET /api/v1/commands declares its capability: approve (items.command) is one row per loaded
// open item whose approve the viewer may send, opening the item page's approve dialog first when that page's button does
// (approvePhase); pause agents (pauses.stop-agents) opens Stop all agents' confirm; resume agents (pauses.resume) sends
// at once, as Resume now does; new task (tasks.create) adds the typed words as Tasks' quick add does.
//
// The command help (design 09-dashboard-item-commands) is behind ? only: every item command, from a static list, as it
// is typed on a source or in a terminal, with what it does.

/** Every item command as it is typed, with what it does (static: the same list whatever page or item is open). */
const COMMAND_HELP: readonly { usage: string; what: MessageKey }[] = [
  { usage: "/approve [notes]", what: "commands.help.approve" },
  { usage: "/revise <feedback>", what: "commands.help.revise" },
  { usage: "/reject <reason>", what: "commands.help.reject" },
  { usage: "/retry", what: "commands.help.retry" },
  { usage: "/resolve [notes]", what: "commands.help.resolve" },
  { usage: "+paths <path>...", what: "commands.help.paths" },
  { usage: "/verdict accept|changes|reject <severity> <reason>", what: "commands.help.verdict" },
  { usage: "/budget [tokens]", what: "commands.help.budget" },
  { usage: "/standing [accept|decline <rule>]", what: "commands.help.standing" },
  { usage: "factory merge <item>", what: "commands.help.merge" },
];

/** The command help: every command, and how to type them. */
function CommandHelp() {
  return (
    <section aria-label={t("commands.label")} data-command-help className="mt-5 border-t border-border pt-4">
      <h3 className={cn(SUB_TITLE, "mb-2")}>{t("commands.label")}</h3>
      <dl className="space-y-3">
        {COMMAND_HELP.map((c) => (
          <div key={c.usage}>
            <dt><code className="rounded-control bg-surface-2 px-1.5 py-0.5 font-mono text-xs break-all text-text-1">{c.usage}</code></dt>
            <dd className="mt-1 text-pretty text-text-2">{t(c.what)}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 text-xs text-pretty text-text-2">{t("commands.helpWhere")}</p>
    </section>
  );
}

/** The page whose raw names are meant for developers: ⌘K lists it as a developer page. */
const DEVELOPER_PAGE = "data";

interface Hit {
  /** Unique among the hits: the page it goes to, `approve:<id>`, or the command's capability. */
  key: string;
  label: string;
  group: "search.pages" | "search.developer" | "search.items" | "search.merged" | "search.closed" | "search.actions";
  /** Other words it is found by. */
  also?: string;
  /** Where it goes; a command has `approve` or `run` instead. */
  to?: string;
  approve?: ItemRow;
  run?: () => void;
}

/** The Runners tab of Health, which "Go to Runners" opens. */
const RUNNERS = `${BASE}health?tab=runners`;

/** The items any list of the page has loaded, by id. */
function loadedItems(client: ReturnType<typeof useQueryClient>): ItemRow[] {
  const seen = new Map<string, ItemRow>();
  for (const [, data] of client.getQueriesData<Items>({ predicate: (q) => typeof q.queryKey[0] === "string" && q.queryKey[0].startsWith(API.items) })) {
    for (const i of data?.items ?? []) if (!seen.has(i.id)) seen.set(i.id, i);
  }
  return [...seen.values()];
}

/** An item's hit: a closed one is labelled Merged (completed) or Closed; a withheld title shows the id. */
function itemHit(i: ItemRow): Hit {
  const group = i.stage !== "CLOSED" ? "search.items" : i.close_reason === "completed" ? "search.merged" : "search.closed";
  return { key: itemPath(i.id), to: itemPath(i.id), label: i.title ?? i.id, group };
}

/** The approve the viewer may send on loaded open item `i`, from its row's commands; undefined when it has none. */
const approveOf = (i: ItemRow) => (i.stage === "CLOSED" ? undefined : i.commands?.find((c) => c.name === "approve" && c.allowed));

/**
 * Approve from ⌘K: the item page's approve. A send that failed or was refused says why: in the dialog, or in the status
 * line where none is open. Where its button opens the approve dialog (a held spec, floor or Rule of Two
 * step: approvePhase), the same dialog, with the spec's default answers, and nothing sent before its confirm; else sent
 * at once. Either way POST /api/v1/items/:id/commands with `approve`; `onClose` once it is sent or cancelled.
 */
function SearchApprove({ row, onClose }: { row: ItemRow; onClose: () => void }) {
  const { on, busy, local, send } = useCommandSend(row.id);
  const phase = approvePhase(row.blocked_reason);
  const detail = useApi<ItemDetail>(API.item(row.id), false);
  const title = row.title ?? row.id;
  const sent = useRef(false);
  const answer = local.approve;
  const problem = !answer ? null : "error" in answer ? plainText(answer.error) : answer.refusal ? plainRefusal(answer.refusal_code, answer.refusal) : null;
  const command = approveOf(row);
  useEffect(() => {
    // Sent once, however often the effect runs; the session's token first.
    if (phase !== null || !on || sent.current || !command) return;
    sent.current = true;
    void send("approve", withPaths(command, ""));
  }, [on]);
  useEffect(() => {
    if (!answer || (problem !== null && phase !== null)) return;
    announceStatus(problem ?? t("search.approveSent", { title }));
    onClose();
  }, [answer]);
  if (phase === null || !detail.data) return null;
  const decisions = phase === "spec_pending" || phase === "max_revisions" ? (detail.data.spec?.decisions ?? []) : [];
  return (
    <ApproveDialog
      title={`${commandLabel("approve")} ${title}`}
      phase={phase}
      answers={chosenAnswers(decisions, initialChoices(decisions))}
      note=""
      busy={busy || !on}
      error={problem}
      returnFocusTo={{ current: null }}
      onSend={(text) => void send("approve", text)}
      onClose={onClose}
    />
  );
}

/** Below this window width the bar has no room for the control's words: its icon stays. */
const WORDS_PX = 820;

/** The top bar's Search or run: a button, not a field, that opens SearchDialog as ⌘K does. */
export function SearchBar({ onOpen }: { onOpen: () => void }) {
  if (!useWide(WORDS_PX)) {
    return (
      <Tooltip text={t("search.bar")} shortcut="⌘K" placement="bottom" align="end" className="shrink-0">
        <Button variant="ghost" size="icon" aria-label={t("search.bar")} aria-keyshortcuts="Meta+K" onClick={onOpen}>
          <Search aria-hidden className="size-4" />
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button aria-label={t("search.bar")} aria-keyshortcuts="Meta+K" onClick={onOpen} className="w-full max-w-80">
      <Search aria-hidden className="size-4 shrink-0 text-text-2" />
      <span className="min-w-0 truncate font-normal text-text-2">{t("search.bar")}</span>
      <span className="ml-auto flex shrink-0 max-lg:hidden"><Kbd hint="⌘K" /></span>
    </Button>
  );
}

/** The search: type to filter, arrows to move, Enter or a click to go there or run it, Escape to close. */
export function SearchDialog({ navigate, onClose }: { navigate: (to: string) => void; onClose: () => void }) {
  const client = useQueryClient();
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);
  const [approving, setApproving] = useState<ItemRow | null>(null);
  // The closed items come from the existing closed=1 read (newest LIST_LIMIT), which the default read leaves out.
  const closed = useApi<Items>(`${API.items}?closed=1`);
  // Commands off for this page's session: no approve to offer.
  const session = useApi<Session>(API.session, false).data;
  const commandsOn = session?.commands_enabled === true;
  const declared = useQuery({ queryKey: ["/api/v1/commands"], queryFn: () => commandsList({}) }).data?.capabilities;
  const pauses = useApi<PausesView>(API.pauses).data;
  const stopped = pauses?.pauses.some((p) => p.name === OWNER_PAUSE) === true;
  const [stopping, setStopping] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<{ id: string; words: string } | null>(null);
  /** Sends one command: closed and said when it went, else its refusal stays in the dialog. */
  const send = async (post: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string, reload: readonly string[]) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await post();
      if (!r.ok) return setError(r.error);
      announceStatus(done);
      for (const key of reload) void client.invalidateQueries({ queryKey: [key] });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const hits = useMemo<Hit[]>(() => {
    const loaded = loadedItems(client);
    const items = loaded.map(itemHit);
    const offers = (id: string) => declared?.some((c) => c.id === id) === true;
    const approvals: Hit[] = commandsOn && offers("items.command")
      ? loaded.filter((i) => approveOf(i) !== undefined).map((i) => ({ key: `approve:${i.id}`, label: t("search.approve", { title: i.title ?? i.id }), group: "search.actions", approve: i }))
      : [];
    const commands: Hit[] = [];
    const token = pauses?.csrf_token;
    if (token && !stopped && offers("pauses.stop-agents")) commands.push({ key: "pauses.stop-agents", label: t("search.pauseAgents"), also: t("stop.button"), group: "search.actions", run: () => setStopping(token) });
    if (token && stopped && offers("pauses.resume"))
      commands.push({ key: "pauses.resume", label: t("search.resumeAgents"), also: t("pause.resume"), group: "search.actions", run: () => void send(() => postResume(token, OWNER_PAUSE), t("search.resumed"), [API.pauses, API.overview]) });
    const words = text.trim();
    // Last of all, so Enter adds a task only when nothing else matches.
    const newTask: Hit[] = words !== "" && session && commandsOn && offers("tasks.create")
      ? [{ key: "tasks.create", label: t("search.newTask", { text: words }), group: "search.actions", run: () => void send(() => postTaskAdd(session.csrf_token, idFor(attempt, words), words), t("search.taskAdded", { text: words }), [API.tasks]) }]
      : [];
    const all: Hit[] = [
      ...PAGES.map((p) => ({ key: BASE + p.path, to: BASE + p.path, label: t(`page.${p.key}` as MessageKey), group: (p.path === DEVELOPER_PAGE ? "search.developer" : "search.pages") as Hit["group"] })),
      ...items.filter((h) => h.group === "search.items"),
      ...items.filter((h) => h.group !== "search.items"),
      // Last, so Enter on a search for an item's title opens it and never approves it.
      ...approvals,
      { key: RUNNERS, to: RUNNERS, label: t("search.goRunners"), group: "search.actions" },
      ...commands,
    ];
    const q = words.toLowerCase();
    return [...(q ? all.filter((h) => [h.label, h.to, h.also].some((x) => x?.toLowerCase().includes(q))) : all), ...newTask];
  }, [client, text, closed.data, commandsOn, declared, pauses, session, busy]);
  const go = (h: Hit | undefined) => {
    if (!h) return;
    if (h.approve) {
      setApproving(h.approve);
      return;
    }
    if (h.run) return h.run();
    onClose();
    if (h.to) navigate(h.to);
  };
  if (stopping !== null) return <StopAgentsDialog token={stopping} onClose={onClose} />;
  if (approving) return <SearchApprove row={approving} onClose={onClose} />;
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setAt((a) => Math.max(0, Math.min(hits.length - 1, a + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter") {
      e.preventDefault();
      go(hits[at]);
    }
  };
  return (
    <ModalPanel
      title={t("search.open")}
      size="md"
      placement="top"
      onClose={onClose}
      header={
        <Input
          type="search"
          value={text}
          placeholder={t("search.placeholder")}
          aria-label={t("search.placeholder")}
          onChange={(e) => {
            setText(e.target.value);
            setAt(0);
            setError(null);
          }}
          onKeyDown={onKey}
          className="w-full"
        />
      }
    >
      {error !== null && <p role="alert" className={cn(ALERT, "mb-2")}>{error}</p>}
      {hits.length === 0 ? (
        <p className="text-text-2">{t("search.none")}</p>
      ) : (
        <ul role="listbox" aria-label={t("search.open")} className="space-y-0.5">
          {hits.map((h, i) => (
            <li key={h.key} role="option" aria-selected={i === at}>
              <Button
                variant="ghost"
                aria-label={`${h.label} ${t(h.group)}`}
                onClick={() => go(h)}
                className={cn("w-full py-1.5 text-left", i === at && "bg-surface-2")}
              >
                <CutText text={h.label} className="min-w-0 flex-1" />
                <span className="shrink-0 text-xs text-text-2">{t(h.group)}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </ModalPanel>
  );
}

/** Each shortcut group's label. */
const GROUP_LABEL: Record<ShortcutGroup, MessageKey> = {
  general: "keys.group.general",
  navigation: "keys.group.navigation",
  chat: "keys.group.chat",
  rows: "keys.group.rows",
  tasks: "keys.group.tasks",
};

/** One shortcut's keys: each key of a sequence ("g w") in its own Kbd, alternatives joined by "or". */
function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
      {keys.map((k, i) => (
        <Fragment key={k}>
          {i > 0 && <span className="px-0.5 text-xs text-text-3">{t("keys.or")}</span>}
          {k.split(" ").map((part, j) => (
            <Fragment key={part + j}>
              {j > 0 && " "}
              <Kbd>{part}</Kbd>
            </Fragment>
          ))}
        </Fragment>
      ))}
    </span>
  );
}

/** The shortcuts by group, one row per action (its keys at the right), then the command help. */
export function HelpDialog({ onClose }: { onClose: () => void }) {
  const groups = SHORTCUT_GROUPS.map((group) => {
    const rows = new Map<Shortcut["what"], string[]>();
    for (const s of SHORTCUTS) if (s.group === group) rows.set(s.what, [...(rows.get(s.what) ?? []), s.keys]);
    return { group, rows: [...rows] };
  });
  return (
    <ModalPanel title={t("keys.title")} onClose={onClose}>
      <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
        {groups.map(({ group, rows }) => (
          <section key={group} aria-label={t(GROUP_LABEL[group])}>
            <h3 className={cn(SUB_TITLE, "mb-1")}>{t(GROUP_LABEL[group])}</h3>
            <ul>
              {rows.map(([what, keys]) => (
                <li key={what} className="flex items-center justify-between gap-4 py-1.5">
                  <span className="min-w-0 text-pretty">{t(what)}</span>
                  <Keys keys={keys} />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <CommandHelp />
    </ModalPanel>
  );
}
