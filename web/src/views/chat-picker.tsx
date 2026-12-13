import { useQuery } from "@tanstack/react-query";
import { FileText, ListTodo, type LucideIcon } from "lucide-react";
import { type ComponentProps, type KeyboardEvent, type ReactNode, type RefObject, useDeferredValue, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { contextsFiles, itemsList, settingsCapabilities } from "../api/generated.js";
import { getJson } from "../api.js";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { Kbd } from "../components/ui/notice.js";
import { FLOAT_BOX, INSET_ROW } from "../components/ui/parts.js";
import { type MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { cn } from "../lib/cn.js";
import { PAGES } from "../pages.js";
import { COMMANDS, DAILY, type OwnerCommand, commandAbout, commandAsk, commandMessage, commandName } from "./chat-commands.js";

// The message box's picker (design 09-dashboard-chat-composer): `/` lists commands, `@` work items, pages and context
// files, `$` skills. Focus never leaves the message box: it is the combobox, the list over it the listbox. A picked
// item, page or file becomes text in the message; a skill a chip in the tray. A command that reads is sent as a message at
// once; one that changes something asks first. Nothing here runs a command: the chat does, and a write it then makes is
// held as any other.

type Trigger = "/" | "@" | "$";

/** The word being typed after a trigger: from its `/`, `@` or `$` (`start`) to the caret (`end`). */
interface Token {
  trigger: Trigger;
  start: number;
  end: number;
  query: string;
}

/**
 * The trigger word the caret is at the end of, or null: the sign starts a word, so "a/b" and "me@host" open nothing. A
 * `/` word with a second slash is a path, and `$5` an amount, not a command or a skill.
 */
function tokenAt(text: string, caret: number): Token | null {
  const m = /(?:^|\s)(\/[^\s/]*|@\S*|\$(?!\d)\S*)$/.exec(text.slice(0, caret));
  if (m === null || /^\S/.test(text.slice(caret))) return null;
  const word = m[1]!;
  return { trigger: word[0] as Trigger, start: caret - word.length, end: caret, query: word.slice(1) };
}

interface Option {
  key: string;
  label: string;
  /** The quiet text after the label: what a command does, a file's folder. */
  detail?: string | undefined;
  /** The quiet word at the row's end: an item's state. */
  note?: string | undefined;
  icon?: LucideIcon;
  /** Why it cannot be picked now; the arrows pass over it. */
  off?: string | undefined;
  /** Also found by this text, after every match in the label: an item's id, a page's path. */
  also?: string | undefined;
  /** What a pick does: text for the message, a command to confirm, or a skill to add. */
  pick: { insert: string } | { command: Picked } | { skill: string };
}

/** A command of the list: the owner's words for it, and whether the registry declares that it changes something. */
interface Picked extends OwnerCommand {
  writes: boolean;
}

interface Group {
  label: MessageKey;
  /** A quiet line at the heading's end. */
  hint?: MessageKey;
  options: Option[];
}

/** The most rows of one group of `@`: more letters find the rest. Fewer before the first letter, so the pages show under the items. */
const GROUP_ROWS = 8;
const FIRST_ROWS = 5;

const plain = (s: string) => s.normalize("NFC").toLowerCase();

/** How well `o` fits `words`, lower first: its label starts with the first, a word of it does, it holds them all, its other text does; null when it does not fit. */
function fit(o: Option, words: readonly string[]): number | null {
  if (words.length === 0) return 0;
  const label = plain(o.label);
  if (words.every((w) => label.includes(w))) return label.startsWith(words[0]!) ? 0 : label.split(/[\s.\-_/]+/).some((x) => x.startsWith(words[0]!)) ? 1 : 2;
  const all = `${label} ${plain(o.detail ?? "")} ${plain(o.also ?? "")}`;
  return words.every((w) => all.includes(w)) ? 3 : null;
}

/** The group's options that fit, the best first, at most `max`, and how well the best one fits. */
function filtered(g: Group, words: readonly string[], max = Number.POSITIVE_INFINITY): Group & { best: number } {
  const fits = g.options.flatMap((o) => {
    const at = fit(o, words);
    return at === null ? [] : [{ o, at: at + (o.off === undefined ? 0 : 10) }];
  }).sort((a, b) => a.at - b.at);
  return { ...g, options: fits.slice(0, max).map((f) => f.o), best: fits[0]?.at ?? 99 };
}

/** A capability as the feature map answers it (src/api/feature-map.ts): a GET reads, any other may change something. */
interface Capability { id: string; permission: string; method: "GET" | "POST" }

/** A skill's row of settings.capabilities (src/runtime/capabilities/capabilities.ts Capability), whose output is declared as a plain object. */
interface Skill { kind: string; name: string; enabled: boolean; description?: string | null; imported?: { state: "ok" | "missing" | "changed" } }

const ITEMS = { queryKey: ["chat", "items"], queryFn: () => itemsList({}), staleTime: 10_000 };
const CAPABILITIES = { queryKey: ["chat", "commands"], queryFn: () => getJson<{ capabilities: Capability[] }>("/api/v1/feature-map/capabilities"), staleTime: Number.POSITIVE_INFINITY };
const SKILLS = { queryKey: ["chat", "skills"], queryFn: () => settingsCapabilities({}), staleTime: 60_000 };

/**
 * What the list shows for `token`. The reads start when the message box is first used (`warm`), not at the first
 * letter, so the list opens full; a file search keeps the last answer's rows that still fit while the next one is read.
 */
function useGroups(token: Token | null, warm: boolean): { groups: Group[]; loading: boolean; failed: boolean } {
  const on = (x: Trigger) => warm || token?.trigger === x;
  const items = useQuery({ ...ITEMS, enabled: on("@") });
  const commands = useQuery({ ...CAPABILITIES, enabled: on("/") });
  const skills = useQuery({ ...SKILLS, enabled: on("$") });
  const q = useDeferredValue(token?.trigger === "@" ? token.query : "");
  const files = useQuery({ queryKey: ["chat", "files", q], queryFn: () => contextsFiles({ q }), enabled: on("@"), staleTime: 30_000, placeholderData: (last) => last });
  if (token === null) return { groups: [], loading: false, failed: false };
  // "tasks.create", "chat-cards" and "docs/plan" find by their parts.
  const words = plain(token.query).split(/[.\-_/:]+/).filter(Boolean);
  const shown = (groups: Group[]) => groups.filter((g) => g.options.length > 0);
  if (token.trigger === "/") {
    // Only a capability with words of the owner's is listed, and one only a paired source's token can call never is.
    const all = COMMANDS.flatMap((c): (Option & { pick: { command: Picked } })[] => {
      const capability = commands.data?.capabilities.find((x) => x.id === c.id && x.permission !== "source");
      return capability ? [{ key: c.words, label: commandName(c), detail: commandAbout(c), also: c.id, pick: { command: { ...c, writes: capability.method !== "GET" } } }] : [];
    });
    const read = { loading: commands.isLoading, failed: commands.isError };
    if (words.length === 0) {
      const daily = COMMANDS.slice(0, DAILY).map((c) => c.words as string);
      return { groups: shown([{ label: "chat.pick.often", hint: "chat.pick.more", options: all.filter((o) => daily.includes(o.key)) }]), ...read };
    }
    // Letters that some command's name holds find by name only; else what the commands do is searched.
    const named = all.filter((o) => (fit(o, words) ?? 3) < 3);
    const of = (writes: boolean) => (named.length > 0 ? named : all).filter((o) => o.pick.command.writes === writes);
    const groups = [filtered({ label: "chat.pick.look", options: of(false) }, words), filtered({ label: "chat.pick.change", options: of(true) }, words)];
    return { groups: shown(groups.sort((a, b) => a.best - b.best)), ...read };
  }
  if (token.trigger === "$") {
    const seen = new Set<string>();
    const rows = ((skills.data?.capabilities ?? []) as unknown as Skill[]).filter((c) => c.kind === "skill" && !seen.has(c.name) && seen.add(c.name));
    const options = rows.map((c): Option => ({
      key: c.name, label: c.name, detail: c.description ?? undefined, pick: { skill: c.name },
      off: c.enabled ? undefined : t(c.imported?.state === "missing" ? "chat.pick.skillMissing" : "chat.pick.skillChanged"),
    }));
    return { groups: shown([filtered({ label: "chat.pick.skills", options }, words)]), loading: skills.isLoading, failed: skills.isError };
  }
  const rows = words.length === 0 ? FIRST_ROWS : GROUP_ROWS;
  const found = filtered({ label: "chat.pick.items", options: (items.data?.items ?? []).map((i): Option => ({
    key: i.id, label: i.title ?? t("chat.untitled"), note: i.state_label, icon: ListTodo, also: i.id, pick: { insert: `@${i.id}` },
  })) }, words, rows);
  const pages = filtered({ label: "chat.pick.pages", options: PAGES.map((p): Option => ({
    key: `page:${p.path}`, label: t(`page.${p.key}` as MessageKey), icon: p.icon, also: `page:${p.path}`, pick: { insert: `@page:${p.path}` },
  })) }, words);
  const fileRows = filtered({ label: "chat.pick.files", options: (files.data?.files ?? []).map(({ context, path }): Option => {
    const cut = path.lastIndexOf("/");
    return { key: `${context}/${path}`, label: path.slice(cut + 1), detail: cut < 0 ? context : `${context}/${path.slice(0, cut)}`, icon: FileText, also: `${context}/${path}`, pick: { insert: `@${context}/${path}` } };
  }) }, words, rows);
  // The files come last: they are read as you type, so a late answer never moves the row you are on.
  return { groups: shown([found, pages, fileRows]), loading: items.isLoading || files.isLoading || files.isPlaceholderData, failed: items.isError || files.isError };
}

/** The most the list is tall (20rem), and the room it keeps to the top of the page's content. */
const MAX_HEIGHT = 320;
const EDGE = 8;

/**
 * The picker of the message box `field`. Spread `props` on the Textarea, call `typed` from its onChange and `keyDown`
 * first in its onKeyDown (true: the picker took the key) and `submit` first on a send (true: the box's text belongs to
 * the picked command, whose Confirm is next). `list` goes in the box's `relative` panel, `confirm` above it. `setText`
 * takes the message after a pick, `addSkill` the picked skill's name, `run` a command's message and the text that stays.
 */
export function useChatPicker({ field, text, setText, addSkill, run, canRun }: {
  field: RefObject<HTMLTextAreaElement | null>;
  text: string;
  setText: (text: string) => void;
  addSkill: (name: string) => void;
  run: (message: string, rest: string) => void;
  /** False while an answer is on its way: a command waits for it. */
  canRun: boolean;
}): {
  props: Partial<ComponentProps<"textarea">>;
  typed: () => void;
  keyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  submit: () => boolean;
  reset: () => void;
  list: ReactNode;
  confirm: ReactNode;
} {
  const [token, setToken] = useState<Token | null>(null);
  const [at, setAt] = useState<string | null>(null);
  const [warm, setWarm] = useState(false);
  const [command, setCommand] = useState<Picked | null>(null);
  // Escape closes the list for the word it was pressed in (where that word starts), until another word is begun.
  const dismissed = useRef<number | null>(null);
  const composing = useRef(false);
  const picking = useRef(false);
  const confirmRow = useRef<HTMLDivElement>(null);
  const id = useId();
  const { groups, loading, failed } = useGroups(token, warm);
  const options = groups.flatMap((g) => g.options).filter((o) => o.off === undefined);
  // A word that is already a whole reference ("@page:tasks") needs no list.
  const whole = token !== null && options.some((o) => "insert" in o.pick && o.pick.insert === token.trigger + token.query);
  const open = token !== null && !whole;
  const active = open ? (options.find((o) => o.key === at) ?? options[0]) : undefined;
  const idOf = (o: Option) => `${id}-${o.key}`;

  const close = () => setToken(null);
  /** The word at the caret, read after a keystroke. */
  const typed = () => {
    const el = field.current;
    const next = el && tokenAt(el.value, el.selectionStart);
    if (!next) dismissed.current = null;
    setToken(next && next.start !== dismissed.current ? next : null);
    setAt(null);
  };

  const pick = (o: Option) => {
    const el = field.current;
    if (!el || token === null) return;
    // A click while Korean is being composed: the blur ends the composition first, so its letters are not typed again.
    if (composing.current) {
      picking.current = true;
      el.blur();
      el.focus();
      picking.current = false;
    }
    const end = Math.max(token.end, tokenAt(el.value, el.selectionStart)?.end ?? 0);
    // A reference ends with one space; a command or a skill leaves the message, with one of the spaces beside it.
    const before = el.value.slice(0, token.start) + ("insert" in o.pick ? `${o.pick.insert} ` : "");
    // `value`, not setRangeText: React sees only the former, and would take the same word typed again for no change.
    el.value = before + el.value.slice(end).replace(/^ /, "");
    el.setSelectionRange(before.length, before.length);
    setText(el.value);
    close();
    if ("command" in o.pick) setCommand(o.pick.command);
    // A change with nothing more to say is asked about at once: the row takes the focus (PickedCommand).
    if (!("command" in o.pick && o.pick.command.writes && !o.pick.command.takes)) el.focus();
    if ("skill" in o.pick) addSkill(o.pick.skill);
  };

  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    // An input method's keys (composing Korean or Japanese) choose its own letters, never a row.
    if (command !== null && !open && e.key === "Escape" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      answer(false);
      return true;
    }
    if (!open || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
    if (e.key === "Escape") {
      dismissed.current = token.start;
      close();
    } else if (active === undefined) {
      return false; // Nothing to pick: Enter sends and the arrows move the caret, as without a list.
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const i = options.indexOf(active) + (e.key === "ArrowDown" ? 1 : -1);
      setAt(options[(i + options.length) % options.length]!.key);
    } else if (e.key === "Enter" || e.key === "Tab") pick(active);
    else return false;
    e.preventDefault();
    return true;
  };

  const answer = (confirmed: boolean) => {
    setCommand(null);
    if (confirmed && command !== null) {
      // The words typed for the command go with it; any other text stays in the box, read from it: `text` may be a tick late.
      const typedText = field.current?.value ?? "";
      run(commandMessage(command, command.takes && command.writes ? typedText.trim() : ""), command.takes && command.writes ? "" : typedText);
    }
    field.current?.focus();
  };
  // A read changes nothing, so it is never asked about: it goes as soon as no other answer is on its way.
  useEffect(() => {
    if (command !== null && !command.writes && canRun) answer(true);
  }, [command, canRun]);

  return {
    typed,
    keyDown,
    submit: () => {
      if (!command?.writes || !command.takes) return false;
      if (text.trim() !== "") confirmRow.current?.querySelector<HTMLElement>("[data-action=command_confirm]")?.focus();
      return true;
    },
    reset: () => {
      close();
      setCommand(null);
    },
    props: {
      role: "combobox",
      "aria-autocomplete": "list",
      "aria-haspopup": "listbox",
      "aria-expanded": open,
      "aria-controls": open ? id : undefined,
      "aria-activedescendant": active && idOf(active),
      onFocus: () => setWarm(true),
      onBlur: () => !picking.current && close(),
      // The caret left the word (a click, an arrow): the list goes. It only opens by typing.
      onSelect: (e) => {
        if (token !== null && tokenAt(e.currentTarget.value, e.currentTarget.selectionStart)?.start !== token.start) close();
      },
      onCompositionStart: () => {
        composing.current = true;
      },
      onCompositionEnd: () => {
        composing.current = false;
      },
    },
    list: open && <PickerList id={id} trigger={token.trigger} query={token.query} groups={groups} active={active} idOf={idOf} loading={loading} failed={failed} setAt={setAt} pick={pick} />,
    confirm: command !== null && (command.writes || !canRun) && <PickedCommand key={command.words} box={confirmRow} command={command} text={text.trim()} canRun={canRun} answer={answer} />,
  };
}

/** What the list says when no row fits, by its sign: without and with letters typed. */
const NONE: Record<Trigger, [MessageKey, MessageKey]> = {
  "/": ["chat.pick.noneYet", "chat.pick.noCommand"],
  "@": ["chat.pick.noneYet", "chat.pick.noItem"],
  "$": ["chat.pick.noSkills", "chat.pick.noSkill"],
};

/** The list itself, over the message box and as wide. It is there at once: a list opened from the keyboard does not move (patterns.md, Motion). */
function PickerList({ id, trigger, query, groups, active, idOf, loading, failed, setAt, pick }: {
  id: string;
  trigger: Trigger;
  query: string;
  groups: Group[];
  active: Option | undefined;
  idOf: (o: Option) => string;
  loading: boolean;
  failed: boolean;
  setAt: (key: string) => void;
  pick: (o: Option) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(MAX_HEIGHT);
  // No taller than the room between the message box and the top bar, so a short window or a phone's keyboard cuts nothing off.
  useLayoutEffect(() => {
    const measure = () => {
      const bottom = box.current?.getBoundingClientRect().bottom ?? 0;
      const top = document.querySelector("[data-scroll-root] > header")?.getBoundingClientRect().bottom ?? 0;
      setHeight(Math.max(120, Math.min(MAX_HEIGHT, bottom - Math.max(top, visualViewport?.offsetTop ?? 0) - EDGE)));
    };
    measure();
    addEventListener("resize", measure);
    visualViewport?.addEventListener("resize", measure);
    return () => {
      removeEventListener("resize", measure);
      visualViewport?.removeEventListener("resize", measure);
    };
  }, []);
  const activeId = active && idOf(active);
  useEffect(() => {
    // The first row brings its group's heading into view with it.
    const row = activeId === undefined ? null : document.getElementById(activeId);
    const first = groups[0]?.options[0];
    (first && activeId === idOf(first) ? row?.parentElement : row)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);
  const label = t(trigger === "/" ? "chat.pick.commands" : trigger === "@" ? "chat.pick.things" : "chat.pick.skills");
  const empty = groups.length === 0;
  return (
    <div
      ref={box}
      data-chat-picker={trigger}
      style={{ maxHeight: height }}
      className={cn("absolute inset-x-0 bottom-full z-20 mb-2 flex flex-col overflow-hidden border border-border shadow-lg", FLOAT_BOX)}
      // The focus stays in the message box, so a click picks and typing goes on.
      onMouseDown={(e) => e.preventDefault()}
    >
      <div id={id} role="listbox" aria-label={label} className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain", !empty && "p-1")}>
        {groups.map((g) => (
          <div key={g.label} role="group" aria-label={t(g.label)}>
            <div aria-hidden className="flex justify-between gap-2 px-2 pt-2 pb-1 text-xs text-text-2">
              <span className="font-medium">{t(g.label)}</span>
              {g.hint && <span>{t(g.hint)}</span>}
            </div>
            {g.options.map((o) => {
              const Icon = o.icon;
              const on = o === active;
              return (
                <div
                  key={o.key}
                  id={idOf(o)}
                  role="option"
                  aria-selected={on}
                  aria-disabled={o.off !== undefined || undefined}
                  title={"command" in o.pick ? o.detail : (o.also ?? o.detail)}
                  onMouseMove={() => o.off === undefined && !on && setAt(o.key)}
                  onClick={() => o.off === undefined && pick(o)}
                  className={cn("flex h-8 cursor-default items-center gap-2 px-2 text-sm max-sm:h-10", INSET_ROW, on && "bg-selected", o.off !== undefined && "opacity-60")}
                >
                  {Icon && <Icon aria-hidden className="size-4 shrink-0 text-text-2" />}
                  <span data-raw className={cn("truncate text-text-1", o.detail === undefined && o.off === undefined ? "min-w-0 flex-1" : "max-w-[60%] shrink-0", "command" in o.pick && "sm:w-52")}>{o.label}</span>
                  {(o.off ?? o.detail) !== undefined && <span data-raw className="min-w-0 flex-1 truncate text-xs text-text-2">{o.off ?? o.detail}</span>}
                  {o.note !== undefined && <span className="shrink-0 text-xs text-text-2">{o.note}</span>}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {(empty || failed) && (
        <p role="status" data-raw className="px-3 py-2.5 text-sm text-text-2 wrap-anywhere">
          {failed ? t("chat.pick.failed") : loading ? t("chat.pick.loading") : t(NONE[trigger][query === "" ? 0 : 1], { query })}
        </p>
      )}
      {!empty && (
        <p aria-hidden className="flex shrink-0 items-center gap-x-4 border-t border-border px-3 py-1.5 text-xs text-text-2 [@media(hover:none)]:hidden">
          <span><Kbd>↑</Kbd> <Kbd>↓</Kbd> {t("chat.pick.keyMove")}</span>
          <span><Kbd>↵</Kbd> {t("chat.pick.keyPick")}</span>
          <span><Kbd>{t("chat.pick.keyEsc")}</Kbd> {t("chat.pick.keyClose")}</span>
        </p>
      )}
    </div>
  );
}

/**
 * A picked command, over the message box. One that changes something is asked about: Confirm sends it, Cancel or Escape
 * drops it; when it takes the owner's words they are typed in the box, which keeps the focus, and shown here. One that
 * only reads is here while another answer is on its way, and goes by itself.
 */
function PickedCommand({ box, command, text, canRun, answer }: { box: RefObject<HTMLDivElement | null>; command: Picked; text: string; canRun: boolean; answer: (confirmed: boolean) => void }) {
  const words = command.writes && command.takes === true;
  const missing = words && text === "";
  const title = command.writes && !missing ? commandAsk(command) : commandName(command);
  const detail = !command.writes ? t("chat.command.next") : missing ? t("chat.command.type") : !canRun ? t("chat.command.wait") : words ? text : commandAbout(command);
  // The focus comes here from the message box, so the next Enter answers: Confirm, or Cancel while Confirm waits.
  useEffect(() => {
    const el = box.current;
    if (command.writes && !words) (el?.querySelector<HTMLElement>("[data-action=command_confirm]:not(:disabled)") ?? el?.querySelector<HTMLElement>("[data-action=command_cancel]"))?.focus();
  }, []);
  return (
    <div
      ref={box}
      role="group"
      aria-label={title}
      data-chat-command={command.words}
      className={cn("mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border border-border-strong p-3", FLOAT_BOX)}
      onKeyDown={(e) => {
        // The Enter that picked the command, still held down, does not confirm it too.
        if (e.repeat && e.key === "Enter") e.preventDefault();
        if (e.key !== "Escape") return;
        e.preventDefault();
        answer(false);
      }}
    >
      <div className="min-w-0 flex-1 basis-60">
        <p className="text-sm font-medium text-text-1 wrap-anywhere">{title}</p>
        <p data-raw role="status" className="line-clamp-3 text-xs text-pretty text-text-2 wrap-anywhere">{detail}</p>
      </div>
      <ButtonRow>
        <Button type="button" variant="secondary" data-action="command_cancel" onClick={() => answer(false)}>{t("common.cancel")}</Button>
        {command.writes && <Button type="button" variant="primary" data-action="command_confirm" disabled={!canRun || missing} onClick={() => answer(true)}>{t("chat.held.confirm")}</Button>}
      </ButtonRow>
    </div>
  );
}

/** The titles of the items a message names by id, in one quiet line over the message box: an id alone says nothing to the reader. */
export function NamedItems({ text }: { text: string }) {
  const ids = [...new Set([...text.matchAll(/(?<=^|\s)@(wi_\w+)/g)].map((m) => m[1]!))];
  const items = useQuery({ ...ITEMS, enabled: ids.length > 0 }).data?.items ?? [];
  const titles = ids.flatMap((id) => items.find((i) => i.id === id)?.title ?? []);
  if (titles.length === 0) return null;
  return <p data-named-items data-raw className="truncate px-3 pb-1.5 text-xs text-text-2" title={titles.join("\n")}>{t("chat.about", { titles: titles.join(" · ") })}</p>;
}
