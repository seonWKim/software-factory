import { useApi } from "../api.js";
import type { DaySourcesOutput, SuggestionsListOutput } from "../api/generated.js";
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
// suggestions.answer, and reads day.sources for the empty state: with no source on it says how to turn one on and links
// to Settings → My day; with a source on it says the factory found nothing to suggest. A pending or failed read of the
// sources counts as no source on.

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
  const sourceOn = useApi<DaySourcesOutput>("/api/v1/activity/sources", false).data?.sources?.some((s) => s.enabled) ?? false;
  return (
    <div>
      <PageHeader title={t("page.suggestions")} description={t("suggestions.intro")} />
      {q.isError ? <ErrorNote error={q.error} /> : !rows ? <Loading label="loading.suggestions" onRetry={() => void q.refetch()} /> : rows.length === 0 ? (sourceOn ? (
        <EmptyState title={t("suggestions.empty.quiet")} description={t("suggestions.empty.quietHelp")} />
      ) : (
        <EmptyState
          title={t("suggestions.empty")}
          description={t("suggestions.empty.noSource")}
          action={<Link href={`${BASE}settings#my-day`} className={LINK_CLASS}>{t("suggestions.settingsLink")}</Link>}
        />
      )) : (
        <>
          <List title={t("suggestions.new")} rows={rows.filter((s) => s.state === "new")} token={token} />
          <List title={t("suggestions.answered")} rows={rows.filter((s) => s.state !== "new")} token={token} />
        </>
      )}
    </div>
  );
}
