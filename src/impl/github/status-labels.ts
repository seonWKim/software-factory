import { incompleteLabel } from "../../shared/pr-body.js";
import { WORK_STATUSES, type WorkStatus } from "../../shared/work-status.js";
import type { GitHubApi } from "../../interfaces/github-credentials.js";
import { GitHubError, type RepoRef } from "./github-client.js";

/**
 * The status labels: name suffix, colour and description. The one place they are defined; setup creates
 * them, doctor checks them, setStatus creates any that is missing. Names are the configured prefix + suffix.
 */
const STATUS_LABELS: Record<WorkStatus, { suffix: string; color: string; description: string }> = {
  triaging: { suffix: "triaging", color: "c5def5", description: "Factory: triage agent is writing the spec" },
  needs_approval: { suffix: "needs approval", color: "fbca04", description: "Factory: spec waits for /approve or /reject" },
  implementing: { suffix: "implementing", color: "1d76db", description: "Factory: implementer agent is working" },
  in_review: { suffix: "in review", color: "5319e7", description: "Factory: reviewer agent is checking the PR" },
  ready_to_merge: { suffix: "ready to merge", color: "0e8a16", description: "Factory: PR passed review; waits for a human merge" },
  needs_human: { suffix: "needs human", color: "d93f0b", description: "Factory: stuck (failed run, loop limit, conflict); see comments" },
  done: { suffix: "done", color: "cccccc", description: "Factory: PR merged" },
  rejected: { suffix: "rejected", color: "000000", description: "Factory: closed without a merge" },
};

export interface StatusLabel {
  status: WorkStatus;
  name: string;
  color: string;
  description: string;
}

/** The eight status labels under `prefix`, in WORK_STATUSES order. */
export function statusLabels(prefix: string): StatusLabel[] {
  return WORK_STATUSES.map((status) => {
    const { suffix, color, description } = STATUS_LABELS[status];
    return { status, name: `${prefix}${suffix}`, color, description };
  });
}

/**
 * Labels the worker sets on a PR beside its status (issue #229): `incomplete` while the implementer reports
 * missing work. Setup creates them and doctor checks them, like the status labels.
 */
export function prFlagLabels(prefix: string): { name: string; color: string; description: string }[] {
  return [{ name: incompleteLabel(prefix), color: "b60205", description: "Factory: the PR reports missing work; not done when merged" }];
}

/**
 * Creates the repository label. Returns "created", or "exists" when GitHub answers 422 already_exists;
 * any other error is thrown.
 */
export async function ensureLabel(
  client: GitHubApi,
  repo: RepoRef,
  label: { name: string; color: string; description: string },
): Promise<"created" | "exists"> {
  try {
    await client.request("POST", `/repos/${repo.owner}/${repo.name}/labels`, {
      name: label.name,
      color: label.color,
      description: label.description,
    });
    return "created";
  } catch (err) {
    if (err instanceof GitHubError && err.status === 422 && err.message.includes("already_exists")) return "exists";
    throw err;
  }
}

/** The intake label's look on the repository; its name is `intake_label`. */
export const INTAKE_LABEL = { color: "5319e7", description: "Work item for the software factory" };

/** Creates each label, printing created / already exists / could not create per label. */
export async function createLabels(
  client: GitHubApi,
  repo: RepoRef,
  labels: readonly { name: string; color: string; description: string }[],
  print: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  for (const l of labels) {
    try {
      const r = await ensureLabel(client, repo, l);
      print(`   "${l.name}": ${r === "created" ? "created" : "already exists"}`);
    } catch (err) {
      print(`   "${l.name}": could not create it: ${err instanceof Error ? err.message.slice(0, 120) : "error"}`);
    }
  }
}

/** The github-issues plugin's setup hook (`npm run setup`): the intake label, the status labels and the PR flag labels. */
export async function setupLabels(
  client: GitHubApi,
  repo: RepoRef,
  config: { intake_label: string; status_label_prefix: string },
  print?: (line: string) => void,
): Promise<void> {
  await createLabels(client, repo, [
    { name: config.intake_label, ...INTAKE_LABEL },
    ...statusLabels(config.status_label_prefix),
    ...prFlagLabels(config.status_label_prefix),
  ], print);
}
