import { RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../components/ui/button.js";
import { ButtonRow } from "../components/ui/button-row.js";
import { CopyIcon, useCopy } from "../components/ui/copy.js";
import { Markdown } from "../components/ui/markdown.js";
import { type MessageKey } from "../i18n/en.js";
import { t } from "../i18n/index.js";
import { ReplyTable, replyParts } from "./chat-card.js";
import { type Said } from "./chat-conversation.js";

// The Chat page's presentational parts (design 09-dashboard-chat): no conversation state, no client calls.

/** The conversation as Markdown: your messages after a bold You label, replies as their text, a blank line between. No images, no failed send, no pending answer. */
const conversationMarkdown = (said: readonly Said[]): string =>
  said
    .filter((m) => m.text !== "" && !(m.who === "you" && m.error !== undefined))
    .map((m) => (m.who === "you" ? `**${t("chat.you")}:** ${m.text}` : m.text))
    .join("\n\n");

/** Copy conversation: a ghost Button that copies the cached messages; "Copied" shows beside it for 1.5 s, as the Copy icon does. */
export function CopyConversation({ said }: { said: readonly Said[] }) {
  const { done, copy } = useCopy(conversationMarkdown(said));
  return (
    <span className="inline-flex items-center gap-1">
      <Button type="button" variant="ghost" onClick={copy}>{t("chat.copyConversation")}</Button>
      <span aria-live="polite" className="text-xs text-text-2">{done ? t("copy.done") : ""}</span>
    </span>
  );
}

/** The example questions of the empty page; one click puts the question in the composer. */
export const EXAMPLES: readonly MessageKey[] = ["chat.example.needs", "chat.example.working", "chat.example.failed", "chat.example.cost"];

/** A reply as readable markdown: paragraphs, lists and code blocks in Markdown, a pipe table as a DataTable. */
export function ChatReply({ text, note, stopped, regenerate }: { text: string; note?: string | undefined; stopped?: true | undefined; regenerate?: { onClick: () => void; disabled: boolean } }) {
  const groups: ({ kind: "md"; text: string } | { kind: "table"; rows: string[][] })[] = [];
  for (const p of replyParts(text)) {
    if (p.kind === "table") {
      groups.push({ kind: "table", rows: p.rows });
      continue;
    }
    const md = p.kind === "code" ? `\`\`\`\n${p.text}\n\`\`\`` : p.text;
    const last = groups.at(-1);
    if (last?.kind === "md") last.text += `\n\n${md}`;
    else groups.push({ kind: "md", text: md });
  }
  return (
    <div className="min-w-0 space-y-3">
      {note !== undefined && <p data-raw className="text-sm text-text-2 wrap-anywhere">{note}</p>}
      {groups.map((g, i) => (g.kind === "md" ? <Markdown key={i} text={g.text} /> : <ReplyTable key={i} rows={g.rows} />))}
      {stopped && <p className="text-sm text-text-2">{t("chat.stoppedNote")}</p>}
      <ButtonRow>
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
  return <p className="text-sm text-text-2">{seconds < ELAPSED_AFTER_S ? t(before) : t(after, { seconds })}</p>;
}
