import { useApi } from "../api.js";
import type { SuggestionsListOutput } from "../api/generated.js";
import { Card } from "../components/ui/card.js";
import { LIST_BOX } from "../components/ui/parts.js";
import { t } from "../i18n/index.js";
import { SUGGESTIONS_KEY, SuggestionItem, type SuggestionRow } from "./suggestions-row.js";

// The suggestions a chat turn read (design 09-dashboard-chat): chat.send's suggestions, drawn under the reply as a Card
// of the Suggestions page's own rows (SuggestionItem), so Accept and Dismiss answer through suggestions.answer as there
// and never run a chat turn. Each row takes its state from the shared suggestions list (SUGGESTIONS_KEY) once that is
// loaded, so an answer here or on the page moves the row to Answered without a reload. The list is not polled here:
// an answer invalidates it.

export function ChatSuggestionsCard({ rows, token }: { rows: readonly SuggestionRow[]; token: string | null }) {
  const live = useApi<SuggestionsListOutput>(SUGGESTIONS_KEY, false).data?.suggestions;
  const shown = rows.map((s) => live?.find((x) => x.id === s.id) ?? s);
  const title = t("suggestions.chatCard");
  return (
    <div data-chat-suggestions className="mt-3">
      <Card title={title} count={shown.length}>
        <ul aria-label={title} className={`divide-y divide-border ${LIST_BOX}`}>
          {shown.map((s) => <SuggestionItem key={s.id} s={s} token={token} />)}
        </ul>
      </Card>
    </div>
  );
}
