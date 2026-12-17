import { RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { Chip } from "../components/ui/chip.js";
import { CopyIcon } from "../components/ui/copy.js";
import { DrawDiagrams } from "../components/ui/diagram.js";
import { Markdown } from "../components/ui/markdown.js";
import { locale, t } from "../i18n/index.js";
import { duration } from "../lib/format.js";
import { ReplyTable, replyParts } from "./chat-card.js";

// The Chat page's presentational parts (design 09-dashboard-chat): no conversation state, no client calls.

/** What a reply's turn cost in US dollars and how long it took; a part that is not known is absent or null. */
export interface ReplyFacts {
  cost_usd?: number | null | undefined;
  duration_ms?: number | undefined;
}

/** "$0.04 · 6s": the cost, then the time; under a cent "<$0.01", under a second "<1s". A part with no value is left out, never shown as zero; null with neither. */
function factsText({ cost_usd, duration_ms }: ReplyFacts): string | null {
  const usd = new Intl.NumberFormat(locale(), { style: "currency", currency: "USD" });
  const parts: string[] = [];
  if (cost_usd) parts.push(cost_usd < 0.005 ? t("chat.underCent", { cent: usd.format(0.01) }) : usd.format(cost_usd));
  if (duration_ms !== undefined) parts.push(duration_ms < 1000 ? t("chat.underSecond") : duration(Math.round(duration_ms / 1000) * 1000));
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** A model's short name as a name ("haiku" → "Haiku"); a full model ID stays as written. */
const modelName = (model: string): string => (/^[a-z]+$/.test(model) ? model[0]!.toUpperCase() + model.slice(1) : model);

/** The quiet line under the message box: the project and the Ask model at the start, the keys at the end. A name with no value is left out. */
export function ComposerFooter({ project, model, hint, memory }: { project: string | undefined; model: string | undefined; hint: string; memory: { on: boolean; toggle: () => void } }) {
  const names = [project, model && modelName(model)].filter(Boolean).join(" · ");
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4 py-2 text-xs sm:justify-between">
      <div className="flex min-w-0 flex-col items-start gap-1">
        <Chip pressed={memory.on} onClick={memory.toggle} data-chat-memory className="min-h-7! px-2 text-xs">
          {t("chat.memory")}: {t(memory.on ? "chat.memoryOn" : "chat.memoryOff")}
        </Chip>
        <p data-chat-memory-hint className="max-w-prose text-text-2">{t("chat.memoryHint")}</p>
      </div>
      {names !== "" && <p data-chat-context data-raw className="max-w-full min-w-0 truncate text-text-2">{names}</p>}
      {/* The keys need a keyboard: a device with no hover pointer (a phone, a tablet) has none, so the hint is hidden there. */}
      <p id={hint} data-chat-keys className="text-center text-balance text-text-3 sm:ml-auto [@media(hover:none)]:hidden">{t("chat.hint")}</p>
    </div>
  );
}

/** A reply as readable markdown: paragraphs, lists and code blocks in Markdown, a pipe table as a DataTable; a ```mermaid block as a picture once the reply is no longer `streaming`. */
export function ChatReply({ text, note, stopped, facts, regenerate, streaming = false }: { text: string; streaming?: boolean; facts?: ReplyFacts | undefined; note?: string | undefined; stopped?: true | undefined; regenerate?: { onClick: () => void; disabled: boolean } }) {
  const groups: ({ kind: "md"; text: string } | { kind: "table"; rows: string[][] })[] = [];
  for (const p of replyParts(text)) {
    if (p.kind === "table") {
      groups.push({ kind: "table", rows: p.rows });
      continue;
    }
    const md = p.kind === "code" ? `\`\`\`${p.lang}\n${p.text}\n\`\`\`` : p.text;
    const last = groups.at(-1);
    if (last?.kind === "md") last.text += `\n\n${md}`;
    else groups.push({ kind: "md", text: md });
  }
  const meta = facts && factsText(facts);
  return (
    <div className="min-w-0 space-y-3">
      {note !== undefined && <p data-raw className="text-sm text-text-2 wrap-anywhere">{note}</p>}
      {groups.map((g, i) => (g.kind === "md" ? <DrawDiagrams key={i} value={!streaming}><Markdown text={g.text} /></DrawDiagrams> : <ReplyTable key={i} rows={g.rows} />))}
      {stopped && <p className="text-sm text-text-2">{t("chat.stoppedNote")}</p>}
      <ButtonRow>
        {meta && <p data-reply-facts className="text-xs text-text-2 tabular-nums">{meta}</p>}
        <CopyIcon value={text} what={t("chat.copyReply")} />
        {regenerate && (
          <Button type="button" variant="ghost" size="icon" aria-label={t("chat.regenerate")} title={t("chat.regenerate")} disabled={regenerate.disabled} onClick={regenerate.onClick}>
            <RotateCw aria-hidden className="size-4" />
          </Button>
        )}
      </ButtonRow>
    </div>
  );
}

/** The names of the images a scan kept from the chat, as one plain sentence; undefined when none was. */
export const withheldNote = (names: readonly string[] | undefined): string | undefined =>
  names?.length ? t("chat.imagesWithheld", { names: names.map((n) => `“${n}”`).join(", ") }) : undefined;

/** Seconds of waiting before the elapsed count shows. */
const ELAPSED_AFTER_S = 5;

/**
 * Beside Stop: "Answering…" until the first reply text arrives, then "Writing the answer…"; from 5 s on with "N s" after
 * it, counted once a second. Plain text, no live role.
 */
export function Elapsed({ startedAt, writing }: { startedAt: number; writing: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const [before, after] = writing ? (["chat.phase.writing", "chat.phase.writingFor"] as const) : (["chat.sending", "chat.sendingFor"] as const);
  return <p data-elapsed className="text-sm text-text-2">{seconds < ELAPSED_AFTER_S ? t(before) : t(after, { seconds })}</p>;
}
