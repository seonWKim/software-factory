// Local copies of src/core/local-cli-run.ts's `shortItemId` and `SHOW_TIME`: importing them would add a legacy import (dependency-direction ratchet), as src/cli/handlers/status/lines.ts does.
const shortItemId = (id: string): string => /^wi_([0-9a-f]{8})/.exec(id)?.[1] ?? id;
const SHOW_TIME = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); // local, no seconds, no zone

/** A stored thread entry, as the store lists it (`listItemMessages`). */
type Message = { seq: number; created_at: string; marker: string; body: string };

/** The marker the controller puts on its reply to a refused command, from any origin (CLI, dashboard, Slack, GitHub). */
const REFUSED_MARKER = "<!-- factory:refused:";

/** The section `factory task show` ends with. */
const LAST_REFUSED = "Last refused command";

/**
 * `factory task show`'s last section (design 04-gate-commands, 2026-11-13): the item's latest refused command with its
 * reason, read from the refusal the controller stored in the item's thread; `(none)` when no command was refused.
 */
export function lastRefusedLines(messages: readonly Message[]): string[] {
  const last = messages.filter((m) => m.marker.startsWith(REFUSED_MARKER)).at(-1);
  if (!last) return ["", LAST_REFUSED, "  (none)"];
  return ["", LAST_REFUSED, `  [${last.seq}] ${SHOW_TIME.format(new Date(last.created_at))}`, ...last.body.split("\n").map((l) => `    ${l}`)];
}

/** The line after a stored item command: where its refusal shows, since the factory decides later; `cli` starts the hint. */
export function refusalHint(id: string, cli: string): string {
  return `If the factory refuses it, \`${cli} task show ${shortItemId(id)}\` says why.`;
}
