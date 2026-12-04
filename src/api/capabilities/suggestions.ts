// The suggestions capabilities (phase 1 of 3 of local-task-tk_022dfa9e): what the factory suggested its owner, and the
// owner's answer. suggestions.list reads them newest first (the chat reads it through call_feature, the CLI through
// `factory suggestions list`); suggestions.answer accepts or dismisses one as the page's acting user, the owner's ID from
// the environment, never a display name. The answer applies only while the suggestion is new: a second one changes
// nothing and answers the stored suggestion with `answered: false`. No code creates a suggestion yet.

import { type Declared, declare, refuse } from "../registry.js";
import { array, boolean, integer, nullable, object, oneOf, optional, string } from "../schema.js";

/** suggestions.list's default and largest `limit`. */
const LIST_LIMIT = 100;
const LIST_MAX = 1000;

const SUGGESTION = object({
  id: string(), kind: oneOf(["automate", "feedback", "link"] as const), title: string(), body: string(), evidence: string(), proposed_action: string(),
  created_at: string(), state: oneOf(["new", "accepted", "dismissed"] as const), answer_reason: nullable(string()), answered_at: nullable(string()), answered_by: nullable(string()),
});

export const SUGGESTIONS: readonly Declared[] = [
  declare({
    id: "suggestions.list", area: "suggestions",
    description: "The factory's suggestions to its owner (kind automate, feedback or link; title, body, evidence, proposed action; state new, accepted or dismissed, with the answer's reason, time and user ID), newest first, at most limit (default 100, at most 1000).",
    permission: "read", method: "GET", path: "/api/v1/suggestions", input: object({ limit: optional(integer()) }),
    output: object({ suggestions: array(SUGGESTION) }),
    run: async (c, i) => ({ suggestions: await c.d.store.listSuggestions(Math.min(Math.max(i.limit ?? LIST_LIMIT, 1), LIST_MAX)) }),
  }),
  declare({
    id: "suggestions.answer", area: "suggestions",
    description: "Answer a new suggestion (id): accept or dismiss, with an optional reason; recorded with the owner's user ID and the time. "
      + "A suggestion already answered keeps its first answer (answered: false). 400 for any other answer, 404 for an unknown id, 503 with no acting user.",
    permission: "owner", method: "POST", path: "/api/v1/suggestions/:id/answer",
    input: object({ id: string(), answer: oneOf(["accept", "dismiss"] as const), reason: optional(string()) }),
    output: object({ answered: boolean(), suggestion: SUGGESTION }),
    run: async (c, i) => {
      const by = c.d.commands?.actor;
      if (!by) return refuse(503, "No acting user: set ui.user_id, or open the dashboard on this machine.");
      let id: string;
      try {
        id = decodeURIComponent(i.id);
      } catch {
        return refuse(404, "No such suggestion.");
      }
      const reason = i.reason?.trim() ? i.reason.trim() : null;
      return (await c.d.store.answerSuggestion({ id, answer: i.answer, reason, by })) ?? refuse(404, "No such suggestion.");
    },
  }),
];
