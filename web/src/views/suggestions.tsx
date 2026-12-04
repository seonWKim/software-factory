import { useApi } from "../api.js";
import type { SuggestionsListOutput } from "../api/generated.js";
import type { Session } from "../api/overview.js";
import { API } from "../api/routes.js";
import { Card } from "../components/ui/card.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import { EmptyState, PageHeader } from "../components/ui/notice.js";
import { ErrorNote, Loading } from "../components/ui/parts.js";
import { t } from "../i18n/index.js";
import { Link } from "../nav.js";
import { BASE } from "../pages.js";
import { SUGGESTIONS_KEY, SuggestionItem, type SuggestionRow } from "./suggestions-row.js";

// The Suggestions page (design 09-dashboard-suggestions): what the factory suggested its owner, as the Proposals page is
// laid out: a PageHeader, then a New card and an Answered card. It reads suggestions.list and answers through
// suggestions.answer, nothing else. With none at all it says how to turn on an activity source.

function List({ title, rows, token }: { title: string; rows: SuggestionRow[]; token: string | null }) {
  if (rows.length === 0) return null;
  return (
    <Card title={title} count={rows.length}>
      <ul aria-label={title} className="divide-y divide-border rounded-control border border-border">
        {rows.map((s) => <SuggestionItem key={s.id} s={s} token={token} />)}
      </ul>
    </Card>
  );
}

export function SuggestionsPage() {
  const q = useApi<SuggestionsListOutput>(SUGGESTIONS_KEY);
  const token = useApi<Session>(API.session, false).data?.csrf_token ?? null;
  const rows = q.data?.suggestions;
  return (
    <div>
      <PageHeader title={t("page.suggestions")} description={t("suggestions.intro")} />
      {q.isError ? <ErrorNote error={q.error} /> : !rows ? <Loading label="loading.suggestions" onRetry={() => void q.refetch()} /> : rows.length === 0 ? (
        <EmptyState
          title={t("suggestions.empty")}
          description={t("suggestions.emptyHelp")}
          action={<Link href={`${BASE}settings#my-day`} className={LINK_CLASS}>{t("suggestions.settingsLink")}</Link>}
        />
      ) : (
        <>
          <List title={t("suggestions.new")} rows={rows.filter((s) => s.state === "new")} token={token} />
          <List title={t("suggestions.answered")} rows={rows.filter((s) => s.state !== "new")} token={token} />
        </>
      )}
    </div>
  );
}
