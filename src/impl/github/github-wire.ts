import type { ExternalIdentity } from "../../interfaces/auth-provider.js";
import type { SourceCloseReason } from "../../interfaces/source-adapter.js";

export interface GhUser {
  id: number;
  login: string;
  type: string;
}
export interface GhIssue {
  number: number;
  title: string;
  body: string | null;
  user: GhUser;
  updated_at: string;
  pull_request?: unknown;
}
/** An issue as the sub-issue calls need it: `id` (not the number) is what the sub-issues API takes. */
export interface GhIssueRef {
  id: number;
  number: number;
  body?: string | null;
  pull_request?: unknown;
}
export interface GhIssueFull extends GhIssue {
  /** Only on the single-issue endpoint. Null when GitHub does not know who closed it. */
  closed_by: GhUser | null;
  /** completed, not_planned, reopened, duplicate, ... ; null when GitHub has none. */
  state_reason?: string | null;
}
/** An issue as the sub-issue and dependency lists return it. */
export interface GhLinkedIssue {
  number: number;
  /** `https://api.github.com/repos/<owner>/<name>`: the linked issue may live in another repository. */
  repository_url?: string;
  state?: string;
  state_reason?: string | null;
  pull_request?: { merged_at?: string | null } | null;
}
export interface GhComment {
  id: number;
  issue_url: string;
  /** `.../pull/<n>#issuecomment-<id>` for a comment on a PR's conversation, `.../issues/<n>#...` on an issue. */
  html_url?: string;
  body: string;
  user: GhUser;
  updated_at: string;
}
/** A PR as the comment commands need it: its number and head branch. */
export interface GhPullHead {
  number: number;
  head: { ref: string };
}
export interface GhCommit {
  sha: string;
  commit: { message: string; committer: { date: string } | null };
}

/** A time in the UTC format GitHub returns for updated_at: `2026-11-07T00:00:00Z`, no milliseconds. */
export function githubTime(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * `github.history_since`: how far back the GitHub forge checks merges (design §5, Merges). Absent: null. A date or an ISO
 * time, returned in GitHub's UTC format; anything else throws an error naming the setting (startup fails).
 */
export function githubHistorySince(github: { history_since?: unknown } | undefined): string | null {
  const v = github?.history_since;
  if (v === undefined || v === null) return null;
  const ms = typeof v === "string" && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(v) ? Date.parse(v) : NaN;
  if (Number.isNaN(ms)) {
    throw new Error(`github.history_since must be a date like 2026-01-01 or a UTC time like 2026-01-01T00:00:00Z, got ${JSON.stringify(v) ?? String(v)}`);
  }
  return githubTime(new Date(ms));
}

export function identity(u: GhUser): ExternalIdentity {
  return { provider: "github", subject: String(u.id), login: u.login };
}

/** "owner/name" from an API repository URL (`.../repos/<owner>/<name>`), or null. */
export function repoOf(url: string | undefined): string | null {
  const m = /\/repos\/([^/]+\/[^/]+)\/?$/.exec(url ?? "");
  return m ? m[1]! : null;
}

/** GitHub's issue state_reason, as far as the factory reads it. */
export function closeReason(r: string | null | undefined): SourceCloseReason | null {
  return r === "completed" || r === "not_planned" ? r : null;
}

export function max(a: string | null, b: string): string {
  return a === null || b > a ? b : a;
}
