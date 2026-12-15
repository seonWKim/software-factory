/** The reply wording the chat strips before the page shows a turn's reply: typed commands beside item cards, buttons where no card is. */

/** A sentence that tells the owner to type a command ("Type `/approve` to start it."): a verb of sending, then the command. Never crosses a line. */
const COMMAND_HINT = /(^|[.!?:][ \t]+)(?:you can |please |to [^.!?\n/]{1,60}, )?(?:type|reply|send|run|use|enter|write|comment)\b[^.!?\n/]{0,40}(?:\/(?:approve|reject|retry|revise|resolve|merge|cancel|answer)\b|\bfactory merge\b)[^.!?\n]*[.!?]?/gim;

/** The reply of a turn that answers item cards, without its "type /approve" sentences: the buttons replace them. Every other word stays, and a reply of nothing else stays whole. */
export function withoutCommandHints(reply: string): string {
  const out = reply.replace(COMMAND_HINT, (_m, before: string) => before.trimEnd()).replace(/\n{3,}/g, "\n\n").trim();
  return out === "" ? reply : out;
}

const BUTTON_PLACE = "(?:(?:shown |right |just )?(?:under|below|beneath|underneath)(?: (?:this|the|my) (?:reply|message|answer))?|(?:on|in|with) (?:this|my) (?:reply|message|answer))";
/** "… with the Merge button under this reply": the part of a sentence that names the button. */
const BUTTON_PART = new RegExp(`,? (?:with|using|by using|via|through|by pressing|by clicking) (?:the |its )?[^.!?,\\n]{0,40}\\bbuttons? ${BUTTON_PLACE}(?=[\\s.,;:!?]|$)`, "gi");
/** A sentence that still points to buttons under the reply, English or Korean. */
const BUTTON_SENTENCE = new RegExp(`[^.!?\\n]*(?:\\bbuttons?\\b[^.!?\\n]{0,30}\\b${BUTTON_PLACE}\\b|\\b(?:under|below|beneath) (?:this|my) (?:reply|message|answer)\\b[^.!?\\n]{0,40}\\bbuttons?\\b|(?:아래|밑)[^.!?\\n]{0,20}버튼)[^.!?\\n]*(?:[.!?]+|$)`, "gim");

/** The reply of a turn that shows no card, without its "use the buttons under this reply": there are none. A reply of nothing else says where to act. */
export function withoutButtonClaims(reply: string): string {
  const out = reply.replace(BUTTON_PART, "").replace(BUTTON_SENTENCE, "");
  if (out === reply) return reply;
  return out.replace(/^[ \t]*(?:[-*]|\d+\.)[ \t]*$\n?/gm, "").replace(/\n{3,}/g, "\n\n").trim() || "Open the item to act on it.";
}

/** The reply as the page shows it: no typed command beside item cards, no button where no card is. */
export const shown = (reply: string, has: { items: boolean; card: boolean }): string => {
  const text = has.items ? withoutCommandHints(reply) : reply;
  return has.card ? text : withoutButtonClaims(text);
};
